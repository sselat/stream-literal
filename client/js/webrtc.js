/**
 * Stream Literal - Gerenciador WebRTC com Arquitetura Direcional Dedicada
 * Garante múltiplos compartilhamentos simultâneos sem conflitos de negociação (glare)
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

    // Conexões de ENVIO (quando EU sou o streamer): viewerPeerId -> RTCPeerConnection
    this.sendConnections = new Map();

    // Conexões de RECEBIMENTO (quando EU sou o viewer): streamerPeerId -> RTCPeerConnection
    this.receiveConnections = new Map();

    // Timers de tolerância para desconexões ICE transitórias: connectionKey -> timeoutId
    this.disconnectTimers = new Map();

    // Filas de ICE Candidates: connectionKey -> [candidate]
    this.iceCandidateQueues = new Map();

    this.hasTurn = false;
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

  async loadIceServers() {
    if (typeof API === 'undefined' || typeof API.getIceServers !== 'function') {
      return;
    }
    try {
      const cfg = await API.getIceServers();
      if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length > 0) {
        this.rtcConfig = { iceServers: cfg.iceServers };
        this.hasTurn = Boolean(cfg.hasTurn);
        console.log(`🌐 [WebRTC] ICE servers carregados (${cfg.provider || 'custom'}, TURN: ${this.hasTurn ? 'ATIVO' : 'desativado'})`);
      }
    } catch (err) {
      console.warn('⚠️ [WebRTC] Mantendo STUN padrão:', err.message);
    }
  }

  /**
   * Insere b=AS e b=TIAS na seção de vídeo do SDP na posição correta (após a linha c=),
   * seguindo a RFC 4566 para máxima compatibilidade entre navegadores e WebView2.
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

  clearDisconnectTimer(key) {
    const timer = this.disconnectTimers.get(key);
    if (timer) {
      clearTimeout(timer);
      this.disconnectTimers.delete(key);
    }
  }

  setupSocketListeners() {
    // Quando outro usuário inicia uma transmissão
    this.socket.on('stream-started', ({ streamerId, user }) => {
      // Se for a nossa própria transmissão, a UI já tratou localmente
      if (streamerId === this.socket.id) return;
      console.log(`📡 [STREAM-STARTED] @${user?.username || streamerId} iniciou transmissão. Aguardando oferta...`);
    });

    // Quando alguém encerra a transmissão
    this.socket.on('stream-stopped', ({ streamerId }) => {
      console.log(`⏹️ [STREAM-STOPPED] Transmissão de ${streamerId} finalizada.`);
      this.closeReceiveConnection(streamerId);
      this.onStreamRemoved(streamerId);
    });

    // Quando um novo usuário entra na sala:
    // Se nós estivermos transmitindo, enviamos uma oferta para ele!
    this.socket.on('user-joined', ({ peer }) => {
      if (this.isSharingScreen && peer.socketId !== this.socket.id) {
        console.log(`👋 Novo usuário @${peer.user.username} entrou. Enviando nossa tela para ele...`);
        this.createSendConnection(peer.socketId);
      }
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
      this.closeSendConnection(peerId);
      this.closeReceiveConnection(peerId);
      this.onStreamRemoved(peerId);
    });
  }

  // ========================================================
  // TRANSMISSÃO (PRODUTOR / SENDER)
  // ========================================================

  async startScreenShare(existingPeers = [], ignoredExes = ['discord.exe', 'stream-literal.exe']) {
    let capturedStream = null;
    let audioFailed = false;

    // 1. Solicita captura de tela em 60 FPS com resolução 1080p
    try {
      capturedStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          cursor: 'always',
          frameRate: { ideal: 60, max: 60 },
          width: { ideal: 1920, max: 1920 },
          height: { ideal: 1080, max: 1080 }
        },
        audio: true
      });
    } catch (err) {
      if (err.name === 'NotReadableError' || err.name === 'OverconstrainedError' || (err.message && err.message.toLowerCase().includes('audio'))) {
        console.warn('⚠️ Não foi possível capturar o áudio do sistema nessa janela/dispositivo. Tentando fallback apenas vídeo...', err);
        audioFailed = true;

        try {
          capturedStream = await navigator.mediaDevices.getDisplayMedia({
            video: {
              cursor: 'always',
              frameRate: { ideal: 60, max: 60 },
              width: { ideal: 1920, max: 1920 },
              height: { ideal: 1080, max: 1080 }
            },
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
          capturedStream.getAudioTracks().forEach(t => {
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

    // Notifica o servidor de sinalização
    this.socket.emit('start-stream');

    // Exibe a própria tela imediatamente na UI local (miniatura e destaque)
    this.onStreamAdded(this.socket.id, this.localStream, this.currentUser);

    // Envia nossa transmissão para todos os outros membros conectados
    existingPeers.forEach((peer) => {
      if (peer.socketId !== this.socket.id) {
        this.createSendConnection(peer.socketId);
      }
    });

    return true;
  }

  // Cria uma conexão de ENVIO dedicada para um espectador específico
  async createSendConnection(viewerPeerId) {
    try {
      await this.iceReadyPromise;
      this.closeSendConnection(viewerPeerId);

      const pc = new RTCPeerConnection(this.rtcConfig);
      this.sendConnections.set(viewerPeerId, pc);
      const queueKey = `send_${viewerPeerId}`;
      this.iceCandidateQueues.set(queueKey, []);

      // Adiciona as faixas de vídeo e áudio da tela local
      if (this.localStream) {
        this.localStream.getTracks().forEach((track) => {
          pc.addTrack(track, this.localStream);
        });
      }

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
        } else if (iceState === 'disconnected') {
          this.clearDisconnectTimer(queueKey);
          const timer = setTimeout(() => {
            if (this.sendConnections.get(viewerPeerId) === pc && ['disconnected', 'failed', 'closed'].includes(pc.iceConnectionState)) {
              this.closeSendConnection(viewerPeerId);
            }
          }, 6000);
          this.disconnectTimers.set(queueKey, timer);
        } else if (iceState === 'failed' || iceState === 'closed' || connState === 'failed') {
          this.clearDisconnectTimer(queueKey);
          this.closeSendConnection(viewerPeerId);
        }
      };

      pc.oniceconnectionstatechange = handleSendState;
      pc.onconnectionstatechange = handleSendState;

      // Configura parâmetros de codificação no sender de vídeo (equilíbrio entre nitidez e FPS)
      const senders = pc.getSenders();
      const videoSender = senders.find(s => s.track && s.track.kind === 'video');
      if (videoSender && videoSender.getParameters) {
        try {
          const params = videoSender.getParameters();
          if (!params.encodings || params.encodings.length === 0) {
            params.encodings = [{}];
          }
          params.encodings[0].maxBitrate = 8_000_000; // até 8 Mbps para 1080p 60fps nítido
          params.encodings[0].maxFramerate = 60;
          // 'balanced' evita derrubar janelas para resoluções mínimas com dimensões ímpares (ex: 480x269)
          params.degradationPreference = 'balanced';
          await videoSender.setParameters(params);
        } catch (pErr) {
          console.warn('[WebRTC] Parâmetros de sender de vídeo:', pErr);
        }
      }

      const offer = await pc.createOffer();
      if (offer.sdp) {
        offer.sdp = this.applyVideoBandwidthSdp(offer.sdp, 8000);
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
      await this.iceReadyPromise;
      console.log(`📥 Recebendo oferta de transmissão de @${fromUser?.username || streamerId}...`);
      this.closeReceiveConnection(streamerId);

      const pc = new RTCPeerConnection(this.rtcConfig);
      this.receiveConnections.set(streamerId, pc);
      const queueKey = `receive_${streamerId}`;
      this.iceCandidateQueues.set(queueKey, []);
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
              this.closeReceiveConnection(streamerId);
              this.onStreamRemoved(streamerId);
            }
          }, 6000);
          this.disconnectTimers.set(queueKey, timer);
        } else if (iceState === 'failed' || connState === 'failed') {
          this.clearDisconnectTimer(queueKey);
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

      // Aplica candidatos ICE que chegaram antes da descrição remota
      const queue = this.iceCandidateQueues.get(queueKey) || [];
      while (queue.length > 0) {
        const cand = queue.shift();
        await pc.addIceCandidate(new RTCIceCandidate(cand)).catch((err) => {
          console.warn('[WebRTC] addIceCandidate (fila):', err.message);
        });
      }

      const answer = await pc.createAnswer();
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

  async handleAnswer(fromPeerId, streamerId, answer) {
    try {
      // Como somos o streamer, procuramos na nossa lista de conexões de envio para o viewer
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
        const queue = this.iceCandidateQueues.get(queueKey);
        if (queue) {
          queue.push(candidate);
        }
      }
    } catch (err) {
      console.error(`Erro ao adicionar candidato ICE:`, err);
    }
  }

  /**
   * Retorna métricas reais da stream recebida (resolução, FPS, tipo de rota P2P/TURN)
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
        route: 'P2P'
      };

      const localCands = new Map();
      const remoteCands = new Map();

      stats.forEach((report) => {
        if (report.type === 'local-candidate') localCands.set(report.id, report);
        if (report.type === 'remote-candidate') remoteCands.set(report.id, report);
      });

      stats.forEach((report) => {
        if (report.type === 'inbound-rtp' && report.kind === 'video') {
          result.width = report.frameWidth || 0;
          result.height = report.frameHeight || 0;
          result.fps = Math.round(report.framesPerSecond || 0);
          result.framesDecoded = report.framesDecoded || 0;
          result.bytesReceived = report.bytesReceived || 0;
        }
        if (report.type === 'candidate-pair' && report.state === 'succeeded' && report.nominated) {
          const lc = localCands.get(report.localCandidateId);
          const rc = remoteCands.get(report.remoteCandidateId);
          if (lc?.candidateType === 'relay' || rc?.candidateType === 'relay') {
            result.route = 'TURN';
          } else if ((lc?.address || lc?.ip || '').includes(':')) {
            result.route = 'IPv6';
          } else {
            result.route = 'P2P';
          }
        }
      });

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

    this.isSharingScreen = false;
    this.onStreamingStateChanged(false);

    // Notifica o servidor
    this.socket.emit('stop-stream');

    // Fecha todas as conexões de envio
    this.sendConnections.forEach((pc, peerId) => {
      this.clearDisconnectTimer(`send_${peerId}`);
      try { pc.close(); } catch {}
    });
    this.sendConnections.clear();

    // Remove nossa stream local da UI
    this.onStreamRemoved(this.socket.id);
  }

  closeSendConnection(viewerPeerId) {
    this.clearDisconnectTimer(`send_${viewerPeerId}`);
    const pc = this.sendConnections.get(viewerPeerId);
    if (pc) {
      this.sendConnections.delete(viewerPeerId);
      try { pc.close(); } catch {}
    }
    this.iceCandidateQueues.delete(`send_${viewerPeerId}`);
  }

  closeReceiveConnection(streamerId) {
    this.clearDisconnectTimer(`receive_${streamerId}`);
    const pc = this.receiveConnections.get(streamerId);
    if (pc) {
      this.receiveConnections.delete(streamerId);
      try { pc.close(); } catch {}
    }
    this.iceCandidateQueues.delete(`receive_${streamerId}`);
  }

  destroy() {
    this.stopScreenShare();
    this.receiveConnections.forEach((pc, peerId) => {
      this.clearDisconnectTimer(`receive_${peerId}`);
      try { pc.close(); } catch {}
    });
    this.receiveConnections.clear();
    this.iceCandidateQueues.clear();
  }
}
