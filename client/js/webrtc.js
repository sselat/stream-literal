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

  /**
   * Prioriza H.264 (aceleração de hardware NVENC/AMF/QuickSync/Mobile/TV),
   * seguido de VP9 e VP8 como fallback, preservando RTX/RED/FEC.
   */
  applyVideoCodecPreferences(pc) {
    try {
      const caps = RTCRtpSender.getCapabilities?.('video') || RTCRtpReceiver.getCapabilities?.('video');
      if (!caps || !Array.isArray(caps.codecs) || caps.codecs.length === 0) return;

      const h264 = [];
      const vp9 = [];
      const vp8 = [];
      const others = [];
      const aux = [];

      for (const codec of caps.codecs) {
        const mime = (codec.mimeType || '').toLowerCase();
        if (mime === 'video/rtx' || mime === 'video/red' || mime === 'video/ulpfec' || mime === 'video/flexfec-03') {
          aux.push(codec);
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

      // Dentro de H.264, prioriza packetization-mode=1 e perfis com ampla aceleração por hardware
      h264.sort((a, b) => {
        const fa = (a.sdpFmtpLine || '').toLowerCase();
        const fb = (b.sdpFmtpLine || '').toLowerCase();
        const score = (f) => {
          let s = 0;
          if (f.includes('packetization-mode=1')) s += 4;
          if (f.includes('profile-level-id=42e0')) s += 3; // Constrained Baseline (compatível com tudo)
          if (f.includes('profile-level-id=6400')) s += 2; // High profile
          if (f.includes('profile-level-id=4d00')) s += 1; // Main profile
          return s;
        };
        return score(fb) - score(fa);
      });

      const ordered = [...h264, ...vp9, ...vp8, ...others, ...aux];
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
   * Configura parâmetros do sender de vídeo para 1080p 60 FPS nítido (até 8 Mbps)
   * mantendo degradationPreference = 'balanced' (previne bug 480x269 no WebView2).
   */
  async applyVideoSenderParameters(pc) {
    const senders = pc.getSenders ? pc.getSenders() : [];
    const videoSender = senders.find((s) => s.track && s.track.kind === 'video');
    if (!videoSender || !videoSender.getParameters) return;

    try {
      const params = videoSender.getParameters();
      if (!params.encodings || params.encodings.length === 0) {
        params.encodings = [{}];
      }
      params.encodings[0].maxBitrate = 8_000_000;
      params.encodings[0].maxFramerate = 60;
      params.degradationPreference = 'balanced';
      await videoSender.setParameters(params);
    } catch (pErr) {
      console.warn('[WebRTC] Parâmetros de sender de vídeo:', pErr);
    }
  }

  /**
   * Insere b=AS e b=TIAS na seção de vídeo do SDP após a linha c= (RFC 4566).
   */
  applyVideoBandwidthSdp(sdp, maxKbps = 8000) {
    if (!sdp) return sdp;
    const maxBps = maxKbps * 1000;
    const sections = sdp.split(/\r?\nm=/);

    for (let i = 1; i < sections.length; i++) {
      if (!sections[i].startsWith('video ')) continue;

      const lines = sections[i].split(/\r?\n/).filter((line) => {
        return !line.startsWith('b=AS:') && !line.startsWith('b=TIAS:');
      });

      const cIndex = lines.findIndex((line) => line.startsWith('c='));
      const insertAt = cIndex !== -1 ? cIndex + 1 : 1;
      lines.splice(insertAt, 0, `b=AS:${maxKbps}`, `b=TIAS:${maxBps}`);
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
      if (err.name === 'NotReadableError' || err.name === 'OverconstrainedError' || (err.message && err.message.toLowerCase().includes('audio'))) {
        console.warn('⚠️ Falha com constraints de áudio estendidas; tentando fallback apenas vídeo...', err);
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

    // 2. Se estiver no App Desktop e o usuário marcou a opção de transmitir som:
    const isDesktop = typeof API !== 'undefined' && API.isDesktopApp() && window.AudioBridge?.isSupported();
    const userWantsAudio = capturedStream.getAudioTracks().length > 0;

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
            if (audioResult?.info?.target_exe) {
              const target = audioResult.info.target_exe.toLowerCase();
              if (target.includes('discord')) {
                this.onNotice('Transmissão de Tela Inteira iniciada! O Discord está silenciado automaticamente para proteger sua chamada de voz.', 'info');
              } else {
                this.onNotice(`Transmissão de Tela Inteira iniciada! Áudio de "${audioResult.info.target_exe}" silenciado da transmissão.`, 'info');
              }
            } else {
              this.onNotice('Transmissão de Tela Inteira iniciada com áudio do sistema.', 'info');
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
        console.warn('⚠️ Loopback Rust não iniciou, mantendo áudio padrão do sistema:', audioErr);
      }
    }

    this.localStream = capturedStream;
    this.isSharingScreen = true;
    this.onStreamingStateChanged(true);

    const hasAudioTrack = this.localStream.getAudioTracks().length > 0;
    if (audioFailed || !hasAudioTrack) {
      console.log('ℹ️ Transmissão iniciada apenas com vídeo.');
      if (this.onNotice) {
        this.onNotice('Transmissão iniciada sem som. Para transmitir áudio, marque a opção "Compartilhar áudio do sistema" na janela de seleção.', 'warning');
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
      await this.ensureFreshIceServers();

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

      // Prioriza H.264 em hardware antes de criar a oferta
      this.applyVideoCodecPreferences(pc);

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
          // Reaplica parâmetros após negociação concluída para garantir 1080p60 / 8 Mbps
          this.applyVideoSenderParameters(pc);
        } else if (iceState === 'disconnected') {
          this.clearDisconnectTimer(queueKey);
          const timer = setTimeout(async () => {
            if (this.sendConnections.get(viewerPeerId) !== pc) return;
            if (pc.iceConnectionState === 'disconnected' && !this.iceRestartAttempted.has(queueKey)) {
              // Tenta ICE Restart automático antes de encerrar (útil para 4G/Wi-Fi)
              this.iceRestartAttempted.add(queueKey);
              try {
                console.log(`🔄 [WebRTC] Tentando ICE Restart para viewer ${viewerPeerId}...`);
                const restartOffer = await pc.createOffer({ iceRestart: true });
                if (restartOffer.sdp) {
                  restartOffer.sdp = this.applyVideoBandwidthSdp(restartOffer.sdp, 8000);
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

      await this.applyVideoSenderParameters(pc);

      const offer = await pc.createOffer();
      if (offer.sdp) {
        offer.sdp = this.applyVideoBandwidthSdp(offer.sdp, 8000);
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
          console.log(`🔄 [WebRTC] Renegociando oferta (ICE Restart) de @${fromUser?.username || streamerId}...`);
          await existingPc.setRemoteDescription(new RTCSessionDescription(offer));
          const restartAnswer = await existingPc.createAnswer();
          if (restartAnswer.sdp) {
            restartAnswer.sdp = this.applyVideoBandwidthSdp(restartAnswer.sdp, 8000);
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

      await this.ensureFreshIceServers();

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
      this.applyVideoCodecPreferences(pc);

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
        answer.sdp = this.applyVideoBandwidthSdp(answer.sdp, 8000);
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

  /**
   * Retorna métricas reais da stream recebida lendo exclusivamente transport.selectedCandidatePairId
   * (elimina oscilação falsa entre P2P e TURN) + codec negociado e RTT.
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
        route: 'P2P',
        codec: '',
        rttMs: null
      };

      const localCands = new Map();
      const remoteCands = new Map();
      const candidatePairs = new Map();
      const codecs = new Map();
      let selectedPairId = null;
      let videoCodecId = null;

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
          videoCodecId = report.codecId || null;
        }
      });

      if (videoCodecId && codecs.has(videoCodecId)) {
        const mime = codecs.get(videoCodecId).mimeType || '';
        result.codec = mime.replace(/^video\//i, '').toUpperCase();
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
      try { pc.close(); } catch {}
    }
    this.iceCandidateQueues.delete(key);
  }

  closeReceiveConnection(streamerId, preserveQueue = false) {
    const key = `receive_${streamerId}`;
    this.clearDisconnectTimer(key);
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
    this.iceCandidateQueues.clear();
    this.iceRestartAttempted.clear();
  }
}
