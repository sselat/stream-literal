/**
 * Stream Literal - Lógica Principal do Aplicativo e Interface
 */

document.addEventListener('DOMContentLoaded', () => {
  // Elementos do DOM - Login
  const loginContainer = document.getElementById('login-container');
  const roomContainer = document.getElementById('room-container');
  const loginForm = document.getElementById('login-form');
  const loginError = document.getElementById('login-error');
  const btnLogin = document.getElementById('btn-login');

  // Elementos do Top Nav
  const roomStatusText = document.getElementById('room-status-text');
  const statusDot = document.querySelector('.status-dot');
  const serverOfflineBanner = document.getElementById('server-offline-banner');
  const btnRetryConnection = document.getElementById('btn-retry-connection');
  const userAvatarInitials = document.getElementById('user-avatar-initials');
  const userDisplayName = document.getElementById('user-display-name');
  const userRoleBadge = document.getElementById('user-role-badge');
  const btnLogout = document.getElementById('btn-logout');
  const btnAdminModal = document.getElementById('btn-admin-modal');
  const btnOpenPasswordModal = document.getElementById('btn-open-password-modal');

  // Elementos da Área Principal (Spotlight)
  const spotlightContainer = document.getElementById('spotlight-container');
  const spotlightEmpty = document.getElementById('spotlight-empty');
  const spotlightPlayerWrapper = document.getElementById('spotlight-player-wrapper');
  const spotlightVideo = document.getElementById('spotlight-video');
  const spotlightStreamerName = document.getElementById('spotlight-streamer-name');
  const spotlightQualityBadge = document.getElementById('spotlight-quality-badge');
  const spotlightAudioIndicator = document.getElementById('spotlight-audio-indicator');
  const spotlightStatusOverlay = document.getElementById('spotlight-status-overlay');
  const spotlightStatusSpinner = document.getElementById('spotlight-status-spinner');
  const spotlightStatusIcon = document.getElementById('spotlight-status-icon');
  const spotlightStatusTitle = document.getElementById('spotlight-status-title');
  const spotlightStatusDesc = document.getElementById('spotlight-status-desc');
  const spotlightUnmutePrompt = document.getElementById('spotlight-unmute-prompt');
  
  // Controles de Mídia do Spotlight
  const spotlightControls = document.getElementById('spotlight-controls');
  const btnSpotlightMute = document.getElementById('btn-spotlight-mute');
  const iconVolumeHigh = document.getElementById('icon-volume-high');
  const iconVolumeMuted = document.getElementById('icon-volume-muted');
  const spotlightVolumeSlider = document.getElementById('spotlight-volume-slider');
  const btnSpotlightPip = document.getElementById('btn-spotlight-pip');
  const btnSpotlightFullscreen = document.getElementById('btn-spotlight-fullscreen');
  const iconFullscreenEnter = document.getElementById('icon-fullscreen-enter');
  const iconFullscreenExit = document.getElementById('icon-fullscreen-exit');

  // Elementos da Barra Lateral
  const sidebarStreams = document.getElementById('sidebar-streams');
  const btnSidebarEdgeTab = document.getElementById('btn-sidebar-edge-tab');
  const connectedCountBadge = document.getElementById('connected-count-badge');
  const streamsThumbnailsContainer = document.getElementById('streams-thumbnails-container');
  const streamsEmptyNotice = document.getElementById('streams-empty-notice');
  const membersOnlineList = document.getElementById('members-online-list');

  // Elementos dos Controles Principais (Floating Dock & Empty State CTA)
  const btnEmptyStartShare = document.getElementById('btn-empty-start-share');
  const btnToggleShare = document.getElementById('btn-toggle-share');
  const iconStartShare = document.getElementById('icon-start-share');
  const iconStopShare = document.getElementById('icon-stop-share');
  const btnToggleShareText = document.getElementById('btn-toggle-share-text');

  // Elementos do Modal Admin
  const adminModal = document.getElementById('admin-modal');
  const btnCloseAdminModal = document.getElementById('btn-close-admin-modal');
  const formCreateUser = document.getElementById('form-create-user');
  const createUserStatus = document.getElementById('create-user-status');
  const adminUsersListTbody = document.getElementById('admin-users-list-tbody');

  // Elementos do Modal Alterar Senha
  const passwordModal = document.getElementById('password-modal');
  const btnClosePasswordModal = document.getElementById('btn-close-password-modal');
  const formChangePassword = document.getElementById('form-change-password');
  const changePasswordStatus = document.getElementById('change-password-status');



  // Estado da Aplicação
  let currentUser = null;
  let socket = null;
  let webrtc = null;
  let activePeers = [];
  // Mapa de streams ativas: peerId -> { stream, user }
  const activeStreams = new Map();
  let pinnedPeerId = null;

  // ========================================================
  // TRAVA DE NAVEGADOR (EXPERIÊNCIA 100% SOFTWARE NATIVO)
  // ========================================================
  function setupDesktopRestrictions() {
    if (!API.isDesktopApp()) return;

    // 1. Desativa menu de contexto (botão direito do navegador)
    // Permite apenas em campos de texto (input/textarea) para copiar e colar
    window.addEventListener('contextmenu', (e) => {
      const isInput = e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.isContentEditable;
      if (!isInput) {
        e.preventDefault();
      }
    });

    // 2. Desativa atalhos de navegador (F5, Ctrl+R, F12, Ctrl+Shift+I, etc.)
    window.addEventListener('keydown', (e) => {
      // Bloqueia recarregamento acidental (F5 / Ctrl+R / Ctrl+Shift+R)
      if (e.key === 'F5' || (e.ctrlKey && (e.key === 'r' || e.key === 'R'))) {
        e.preventDefault();
        return;
      }

      // Bloqueia DevTools e atalhos de depuração (F12 / Ctrl+Shift+I / Ctrl+Shift+J)
      if (e.key === 'F12' || (e.ctrlKey && e.shiftKey && ['i', 'I', 'j', 'J', 'c', 'C'].includes(e.key))) {
        e.preventDefault();
        return;
      }

      // Bloqueia exibição de código fonte (Ctrl+U)
      if (e.ctrlKey && (e.key === 'u' || e.key === 'U')) {
        e.preventDefault();
      }
    });
  }

  setupDesktopRestrictions();

  // ========================================================
  // INICIALIZAÇÃO E AUTENTICAÇÃO
  // ========================================================
  async function init() {
    await API.discoverServerUrl();
    currentUser = await API.getMe();
    if (currentUser) {
      showRoomView();
      connectSocket();
    } else {
      showLoginView();
    }
  }

  function showLoginView() {
    loginContainer.style.display = 'flex';
    roomContainer.style.display = 'none';
  }

  function showRoomView() {
    loginContainer.style.display = 'none';
    roomContainer.style.display = 'flex';

    // Preenche dados do usuário logado
    userDisplayName.textContent = '@' + currentUser.username;
    userAvatarInitials.textContent = currentUser.username.substring(0, 2).toUpperCase();
    
    if (currentUser.is_admin) {
      userRoleBadge.textContent = 'Admin';
      btnAdminModal.style.display = 'inline-flex';
    } else {
      userRoleBadge.textContent = 'Membro';
      btnAdminModal.style.display = 'none';
    }

    updateStreamsEmptyNotice();
  }

  // Formulário de Login
  loginForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    loginError.style.display = 'none';
    btnLogin.disabled = true;
    btnLogin.innerHTML = '<span>Entrando...</span>';

    const username = document.getElementById('username').value.trim();
    const password = document.getElementById('password').value;

    try {
      const data = await API.login(username, password);
      currentUser = data.user;
      const remDevice = document.getElementById('remember-device');
      if (remDevice && remDevice.checked) {
        localStorage.setItem('stream_literal_saved_user', username);
      } else {
        localStorage.removeItem('stream_literal_saved_user');
      }
      showRoomView();
      connectSocket();
    } catch (err) {
      loginError.textContent = err.message;
      loginError.style.display = 'block';
    } finally {
      btnLogin.disabled = false;
      btnLogin.innerHTML = '<span>Entrar na Sala</span>';
    }
  });

  // Logout
  btnLogout.addEventListener('click', () => {
    if (confirm('Deseja realmente sair da Stream Literal?')) {
      if (webrtc) webrtc.destroy();
      if (socket) socket.disconnect();
      API.removeToken();
      window.location.reload();
    }
  });

  // Função para exibir alertas e avisos visuais no topo
  function showNotice(message, type = 'info') {
    const existing = document.getElementById('app-toast-notice');
    if (existing) existing.remove();

    const toast = document.createElement('div');
    toast.id = 'app-toast-notice';
    toast.className = `toast-notice toast-${type}`;
    toast.textContent = message;

    document.body.appendChild(toast);

    setTimeout(() => {
      toast.classList.add('toast-show');
    }, 10);

    setTimeout(() => {
      toast.classList.remove('toast-show');
      setTimeout(() => toast.remove(), 350);
    }, 6000);
  }

  // ========================================================
  // CONTROLE DO ESTADO DE CONEXÃO E BANNER OFFLINE
  // ========================================================
  let wasOffline = false;

  function showOfflineBanner() {
    if (serverOfflineBanner) {
      serverOfflineBanner.style.display = 'block';
    }
    if (statusDot) {
      statusDot.classList.remove('status-online');
      statusDot.classList.add('status-offline');
    }
  }

  function hideOfflineBanner() {
    if (serverOfflineBanner) {
      serverOfflineBanner.style.display = 'none';
    }
    if (statusDot) {
      statusDot.classList.remove('status-offline');
      statusDot.classList.add('status-online');
    }
  }

  if (btnRetryConnection) {
    btnRetryConnection.addEventListener('click', async () => {
      btnRetryConnection.innerHTML = '<span>Localizando sinal...</span>';
      btnRetryConnection.disabled = true;
      try {
        await API.discoverServerUrl();
        if (socket) {
          socket.disconnect();
          connectSocket();
        }
      } catch (err) {
        console.warn('Erro ao tentar reconectar:', err);
      } finally {
        setTimeout(() => {
          btnRetryConnection.disabled = false;
          btnRetryConnection.innerHTML = `
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M23 4v6h-6"></path><path d="M1 20v-6h6"></path><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"></path></svg>
            <span>Reconectar</span>
          `;
        }, 1500);
      }
    });
  }

  // ========================================================
  // CONEXÃO SOCKET.IO E WEBRTC
  // ========================================================
  function connectSocket() {
    const token = API.getToken();
    socket = io(API.getServerUrl(), {
      auth: { token },
      transports: ['websocket'], // Conexão persistente WebSocket pura (evita problemas de polling Anycast no Cloudflare)
      reconnection: true,
      reconnectionAttempts: 20,
      reconnectionDelay: 1000,
      reconnectionDelayMax: 5000,
      timeout: 10000
    });

    socket.on('connect', () => {
      hideOfflineBanner();
      roomStatusText.textContent = 'Sala Única Conectada';
      if (wasOffline) {
        showNotice('🚀 Conexão restabelecida com a base estelar!', 'success');
        wasOffline = false;
      }
      console.log('✅ Conectado à sala única.');
    });

    socket.on('connect_error', (err) => {
      console.warn('Conexão Socket.io instável ou reconectando:', err.message);
      wasOffline = true;
      roomStatusText.textContent = 'Sinal Perdido';
      showOfflineBanner();
    });

    socket.on('disconnect', (reason) => {
      console.warn('Socket desconectado:', reason);
      if (reason !== 'io client disconnect') {
        wasOffline = true;
        roomStatusText.textContent = 'Desconectado';
        showOfflineBanner();
      }
    });

    // Inicializa WebRTC com arquitetura de conexões direcionais dedicadas
    webrtc = new WebRTCManager(
      socket,
      currentUser,
      handleStreamAdded,
      handleStreamRemoved,
      handleStreamingStateChanged,
      showNotice,
      handleConnectionStateChanged
    );

    // Estado inicial da sala recebido do servidor
    socket.on('room-state', ({ selfId, peers }) => {
      activePeers = peers;
      updateMembersList();
    });

    // Novo usuário entrou
    socket.on('user-joined', ({ peer }) => {
      const exists = activePeers.some(p => p.socketId === peer.socketId);
      if (!exists) activePeers.push(peer);
      updateMembersList();
    });

    // Usuário saiu
    socket.on('user-left', ({ peerId }) => {
      activePeers = activePeers.filter(p => p.socketId !== peerId);
      updateMembersList();
      handleStreamRemoved(peerId);
    });

    // Usuário começou a transmitir
    socket.on('stream-started', ({ peerId, streamerId, user }) => {
      const targetId = streamerId || peerId;
      const peer = activePeers.find(p => p.socketId === targetId);
      if (peer) peer.isStreaming = true;
      updateMembersList();
    });

    // Usuário parou de transmitir
    socket.on('stream-stopped', ({ peerId, streamerId }) => {
      const targetId = streamerId || peerId;
      const peer = activePeers.find(p => p.socketId === targetId);
      if (peer) peer.isStreaming = false;
      updateMembersList();
      handleStreamRemoved(targetId);
    });
  }

  // ========================================================
  // GERENCIAMENTO DE STREAMS E DESTAQUE (SPOTLIGHT)
  // ========================================================

  function updateStreamsEmptyNotice() {
    if (!streamsEmptyNotice) return;
    if (activeStreams.size === 0) {
      streamsEmptyNotice.style.display = 'flex';
    } else {
      streamsEmptyNotice.style.display = 'none';
    }
  }

  function handleStreamAdded(peerId, stream, user) {
    console.log(`🎥 Stream adicionada/atualizada do peer: ${peerId}`);
    activeStreams.set(peerId, { stream, user });
    renderStreamThumbnail(peerId, stream, user);
    updateStreamsEmptyNotice();
    if (typeof TVMode !== "undefined") TVMode.updateSwitcher();

    // Se nenhuma transmissão estiver destacada no momento, destaca esta automaticamente
    if (!pinnedPeerId || !activeStreams.has(pinnedPeerId)) {
      pinStream(peerId);
    } else if (pinnedPeerId === peerId) {
      // Se era a stream atualmente destacada, atualiza o stream object
      pinStream(peerId);
    }
  }

  function handleStreamRemoved(peerId) {
    activeStreams.delete(peerId);
    peerConnectionStates.delete(peerId);

    const thumbEl = document.getElementById(`thumb-${peerId}`);
    if (thumbEl) thumbEl.remove();
    updateStreamsEmptyNotice();
    if (typeof TVMode !== "undefined") TVMode.updateSwitcher();

    if (pinnedPeerId === peerId) {
      pinnedPeerId = null;
      const remainingPeerIds = Array.from(activeStreams.keys());
      if (remainingPeerIds.length > 0) {
        pinStream(remainingPeerIds[0]);
      } else {
        resetSpotlight();
      }
    }
  }

  const peerConnectionStates = new Map();
  let statsMonitorTimer = null;

  function showSpotlightStatus(mode, title, desc) {
    if (!spotlightStatusOverlay) return;
    spotlightStatusOverlay.style.display = 'flex';
    spotlightStatusOverlay.classList.toggle('is-error', mode === 'error');
    if (spotlightStatusSpinner) spotlightStatusSpinner.style.display = mode === 'loading' ? 'block' : 'none';
    if (spotlightStatusIcon) {
      spotlightStatusIcon.style.display = mode === 'error' ? 'block' : 'none';
      spotlightStatusIcon.textContent = '⚠️';
    }
    if (spotlightStatusTitle) spotlightStatusTitle.textContent = title;
    if (spotlightStatusDesc) spotlightStatusDesc.textContent = desc;
  }

  function hideSpotlightStatus() {
    if (spotlightStatusOverlay) {
      spotlightStatusOverlay.style.display = 'none';
      spotlightStatusOverlay.classList.remove('is-error');
    }
  }

  function handleConnectionStateChanged(peerId, state, detail = {}) {
    peerConnectionStates.set(peerId, { state, detail });
    if (peerId !== pinnedPeerId) return;

    const username = detail.user?.username || 'streamer';
    if (state === 'connecting') {
      if (!spotlightVideo || spotlightVideo.videoWidth === 0) {
        showSpotlightStatus('loading', `Conectando a @${username}...`, 'Negociando rota WebRTC (P2P / TURN).');
      }
    } else if (state === 'reconnecting') {
      showSpotlightStatus('loading', `Sinal instável com @${username}...`, 'Tentando restabelecer o vídeo automaticamente.');
    } else if (state === 'connected' || state === 'receiving') {
      if (spotlightVideo && spotlightVideo.videoWidth > 0) {
        hideSpotlightStatus();
      }
      if (spotlightVideo && spotlightVideo.paused && spotlightVideo.srcObject) {
        playSpotlightSafely(spotlightVideo.muted);
      }
    } else if (state === 'failed') {
      const hint = detail.hasTurn
        ? 'A conexão P2P/TURN falhou. Tente clicar em Reconectar ou verifique sua rede.'
        : 'Bloqueio de rede (CGNAT/IPv4 sem IPv6). Configure um servidor TURN no host ou ative IPv6 na rede.';
      showSpotlightStatus('error', `Não foi possível receber vídeo de @${username}`, hint);
      if (spotlightQualityBadge) spotlightQualityBadge.textContent = 'Sem rota P2P';
    }
  }

  function playSpotlightSafely(shouldStayMuted) {
    if (!spotlightVideo || !spotlightVideo.srcObject) return;
    const playPromise = spotlightVideo.play();
    if (playPromise !== undefined) {
      playPromise.then(() => {
        if (spotlightUnmutePrompt && !spotlightVideo.muted) {
          spotlightUnmutePrompt.style.display = 'none';
        }
      }).catch((err) => {
        if (err && err.name === 'AbortError') {
          return; // Nova atribuição de stream em andamento
        }
        if (err && err.name === 'NotAllowedError' && !shouldStayMuted) {
          // Fallback: inicia o vídeo mutado imediatamente para evitar tela preta por bloqueio de autoplay
          console.warn('Autoplay com som bloqueado pelo navegador; iniciando mutado com botão de desbloqueio.');
          spotlightVideo.muted = true;
          iconVolumeHigh.style.display = 'none';
          iconVolumeMuted.style.display = 'block';
          spotlightVideo.play().catch(() => {});
          if (spotlightUnmutePrompt) spotlightUnmutePrompt.style.display = 'inline-flex';
          return;
        }
        console.warn('Reprodução da tela destacada aguardando:', err?.message || err);
      });
    }
  }

  if (spotlightUnmutePrompt) {
    spotlightUnmutePrompt.addEventListener('click', () => {
      const currentVol = parseFloat(spotlightVolumeSlider.value) || 0.8;
      spotlightVideo.muted = false;
      spotlightVideo.volume = currentVol;
      iconVolumeHigh.style.display = 'block';
      iconVolumeMuted.style.display = 'none';
      spotlightUnmutePrompt.style.display = 'none';
      spotlightVideo.play().catch(() => {});
    });
  }

  // Esconde overlay de carregamento assim que o primeiro frame real for renderizado
  spotlightVideo.addEventListener('loadeddata', () => {
    if (spotlightVideo.videoWidth > 0) hideSpotlightStatus();
  });
  spotlightVideo.addEventListener('playing', () => {
    if (spotlightVideo.videoWidth > 0) hideSpotlightStatus();
  });
  spotlightVideo.addEventListener('resize', () => {
    if (spotlightVideo.videoWidth > 0) hideSpotlightStatus();
  });

  function startQualityStatsMonitor() {
    clearInterval(statsMonitorTimer);
    statsMonitorTimer = setInterval(async () => {
      if (!pinnedPeerId || !spotlightVideo || !spotlightVideo.srcObject) return;

      const isSelf = pinnedPeerId === socket?.id;
      const vw = spotlightVideo.videoWidth || 0;
      const vh = spotlightVideo.videoHeight || 0;

      if (vw > 0 && vh > 0) {
        hideSpotlightStatus();
      }

      if (isSelf) {
        const vt = spotlightVideo.srcObject.getVideoTracks()[0];
        const st = vt?.getSettings ? vt.getSettings() : {};
        const w = st.width || vw;
        const h = st.height || vh;
        const fps = Math.round(st.frameRate || 0);
        const label = h ? `${h}p${fps ? ' • ' + fps + ' FPS' : ''}` : 'Transmitindo';
        if (spotlightQualityBadge) spotlightQualityBadge.textContent = label;
        return;
      }

      if (webrtc && typeof webrtc.getReceiveStats === 'function') {
        const stats = await webrtc.getReceiveStats(pinnedPeerId);
        if (!stats) return;
        const w = stats.width || vw;
        const h = stats.height || vh;
        if (w > 0 && h > 0) {
          hideSpotlightStatus();
          const resLabel = (w === 1920 && h === 1080) ? '1080p'
            : (w === 1280 && h === 720) ? '720p'
            : `${w}×${h}`;
          const fpsPart = stats.fps > 0 ? ` • ${stats.fps} FPS` : '';
          const routePart = stats.route ? ` • ${stats.route}` : '';
          const badgeText = `${resLabel}${fpsPart}${routePart}`;
          if (spotlightQualityBadge) spotlightQualityBadge.textContent = badgeText;
          const tvQualityEl = document.getElementById('tv-quality-pill');
          if (tvQualityEl) tvQualityEl.textContent = badgeText;
        }
      }
    }, 2000);
  }

  function pinStream(peerId) {
    const streamData = activeStreams.get(peerId);
    if (!streamData) return;

    const isSameStream = (pinnedPeerId === peerId && spotlightVideo.srcObject === streamData.stream);
    pinnedPeerId = peerId;
    const { stream, user } = streamData;

    // Evita reatribuir srcObject quando áudio e vídeo chegam em eventos ontrack separados
    if (!isSameStream) {
      spotlightVideo.srcObject = stream;
      spotlightVideo.playsInline = true;
      spotlightVideo.autoplay = true;
      if (spotlightUnmutePrompt) spotlightUnmutePrompt.style.display = 'none';
    }

    const isSelf = (peerId === socket?.id);
    const isTransmitting = webrtc && webrtc.isSharingScreen;
    let shouldStayMuted = false;

    if (isSelf) {
      shouldStayMuted = true;
      spotlightVideo.muted = true;
      spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill">🔇 Sua tela (áudio silenciado para você não ter eco • Transmitindo normalmente)</span>';
      iconVolumeHigh.style.display = 'none';
      iconVolumeMuted.style.display = 'block';
    } else if (isTransmitting) {
      // Proteção contra eco mútuo (Opção A): se você está transmitindo a tela, a stream assistida é silenciada localmente
      shouldStayMuted = true;
      spotlightVideo.muted = true;
      spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill" title="Silenciado automaticamente para evitar loop de áudio com a sua própria transmissão">🔇 Áudio pausado (você está transmitindo • evita loop de eco)</span>';
      iconVolumeHigh.style.display = 'none';
      iconVolumeMuted.style.display = 'block';
    } else {
      const hasAudio = stream.getAudioTracks().length > 0;
      spotlightAudioIndicator.innerHTML = hasAudio
        ? '<span class="audio-status-pill">🔊 Áudio ativo</span>'
        : '<span class="audio-status-pill" style="color: var(--text-dim);">Sem áudio</span>';

      const currentVol = parseFloat(spotlightVolumeSlider.value);
      if (currentVol === 0) {
        shouldStayMuted = true;
        spotlightVideo.muted = true;
        iconVolumeHigh.style.display = 'none';
        iconVolumeMuted.style.display = 'block';
      } else {
        spotlightVideo.muted = false;
        spotlightVideo.volume = currentVol;
        iconVolumeHigh.style.display = 'block';
        iconVolumeMuted.style.display = 'none';
      }
    }

    spotlightStreamerName.textContent = '@' + (user?.username || 'usuário');

    spotlightEmpty.style.display = 'none';
    spotlightPlayerWrapper.style.display = 'flex';

    if (isSelf || spotlightVideo.videoWidth > 0) {
      hideSpotlightStatus();
    } else {
      const connInfo = peerConnectionStates.get(peerId);
      if (connInfo && connInfo.state === 'failed') {
        handleConnectionStateChanged(peerId, 'failed', connInfo.detail);
      } else {
        showSpotlightStatus('loading', `Conectando a @${user?.username || 'streamer'}...`, 'Aguardando primeiros quadros de vídeo...');
      }
    }

    // Dispara a reprodução apenas se for stream nova ou se estiver pausado
    if (!isSameStream || spotlightVideo.paused) {
      playSpotlightSafely(shouldStayMuted);
    }

    startQualityStatsMonitor();

    // Atualiza borda de destaque na barra de miniaturas
    document.querySelectorAll('.stream-thumb-card').forEach((el) => {
      el.classList.remove('active-pin');
    });
    const currentThumb = document.getElementById(`thumb-${peerId}`);
    if (currentThumb) currentThumb.classList.add('active-pin');

    // Exibe brevemente os controles ao fixar uma stream
    showControls();
    if (typeof TVMode !== "undefined") TVMode.onStreamPinned(peerId, user);
  }

  function resetSpotlight() {
    clearInterval(statsMonitorTimer);
    statsMonitorTimer = null;
    pinnedPeerId = null;
    spotlightVideo.srcObject = null;
    hideSpotlightStatus();
    if (spotlightUnmutePrompt) spotlightUnmutePrompt.style.display = 'none';
    if (spotlightQualityBadge) spotlightQualityBadge.textContent = 'Conectando...';
    spotlightPlayerWrapper.style.display = 'none';
    spotlightEmpty.style.display = 'flex';
    if (typeof TVMode !== "undefined") TVMode.onResetSpotlight();
  }

  function renderStreamThumbnail(peerId, stream, user) {
    const existing = document.getElementById(`thumb-${peerId}`);
    if (existing) {
      const existingVideo = existing.querySelector('video');
      if (existingVideo && existingVideo.srcObject === stream) {
        existing.classList.toggle('active-pin', pinnedPeerId === peerId);
        if (existingVideo.paused) existingVideo.play().catch(() => {});
        return;
      }
      existing.remove();
    }

    const card = document.createElement('div');
    card.id = `thumb-${peerId}`;
    card.className = 'stream-thumb-card' + (pinnedPeerId === peerId ? ' active-pin' : '');
    card.title = 'Clique para destacar esta tela';

    const video = document.createElement('video');
    video.autoplay = true;
    video.playsInline = true;
    video.muted = true; // Miniaturas sempre silenciosas
    video.srcObject = stream;

    const overlay = document.createElement('div');
    overlay.className = 'stream-thumb-overlay';

    const name = document.createElement('span');
    name.className = 'stream-thumb-name';
    name.textContent = '@' + (user?.username || 'usuário');

    const badge = document.createElement('span');
    badge.className = 'stream-thumb-badge';
    badge.textContent = 'AO VIVO';

    overlay.appendChild(name);
    overlay.appendChild(badge);
    card.appendChild(video);
    card.appendChild(overlay);

    card.addEventListener('click', () => {
      pinStream(peerId);
    });

    streamsThumbnailsContainer.appendChild(card);

    // Inicia reprodução da miniatura
    const playPromise = video.play();
    if (playPromise !== undefined) {
      playPromise.catch(() => {
        video.onloadedmetadata = () => video.play().catch(() => {});
      });
    }
  }

  // ========================================================
  // CONTROLES DO PLAYER SPOTLIGHT
  // ========================================================

  // Slider de Volume
  spotlightVolumeSlider.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    spotlightVideo.volume = val;

    if (val === 0) {
      spotlightVideo.muted = true;
      iconVolumeHigh.style.display = 'none';
      iconVolumeMuted.style.display = 'block';
      if (pinnedPeerId === socket?.id) {
        spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill">🔇 Sua tela (áudio silenciado para você não ter eco • Transmitindo normalmente)</span>';
      }
    } else {
      spotlightVideo.muted = false;
      iconVolumeHigh.style.display = 'block';
      iconVolumeMuted.style.display = 'none';
      if (pinnedPeerId === socket?.id) {
        spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill" style="color: var(--warning);">🔊 Sua tela (áudio local ativo • cuidado com eco)</span>';
      }
    }
  });

  // Botão de Mutar/Desmutar
  btnSpotlightMute.addEventListener('click', () => {
    if (spotlightVideo.muted) {
      spotlightVideo.muted = false;
      const targetVol = parseFloat(spotlightVolumeSlider.value) || 0.8;
      spotlightVideo.volume = targetVol;
      spotlightVolumeSlider.value = targetVol;
      iconVolumeHigh.style.display = 'block';
      iconVolumeMuted.style.display = 'none';

      if (pinnedPeerId === socket?.id) {
        spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill" style="color: var(--warning);">🔊 Sua tela (áudio local ativo • cuidado com eco)</span>';
        showNotice('🔊 Áudio da sua tela ativado no player local. Cuidado com microfonia se não estiver usando fone.', 'warning');
      }
    } else {
      spotlightVideo.muted = true;
      iconVolumeHigh.style.display = 'none';
      iconVolumeMuted.style.display = 'block';

      if (pinnedPeerId === socket?.id) {
        spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill">🔇 Sua tela (áudio silenciado para você não ter eco • Transmitindo normalmente)</span>';
      }
    }
  });

  // Botão de Tela Cheia
  btnSpotlightFullscreen.addEventListener('click', () => {
    if (!document.fullscreenElement) {
      spotlightPlayerWrapper.requestFullscreen().catch(err => {
        console.error('Erro ao entrar em fullscreen:', err);
      });
    } else {
      document.exitFullscreen().catch(err => {
        console.error('Erro ao sair de fullscreen:', err);
      });
    }
  });

  // Atualização do ícone ao entrar/sair de fullscreen (inclusive via tecla ESC)
  document.addEventListener('fullscreenchange', () => {
    const isFullscreen = !!document.fullscreenElement;
    document.body.classList.toggle('is-fullscreen', isFullscreen);
    if (isFullscreen) {
      iconFullscreenEnter.style.display = 'none';
      iconFullscreenExit.style.display = 'block';
      btnSpotlightFullscreen.title = 'Sair da Tela Cheia';
    } else {
      iconFullscreenEnter.style.display = 'block';
      iconFullscreenExit.style.display = 'none';
      btnSpotlightFullscreen.title = 'Tela Cheia';
    }
  });

  // Duplo clique no vídeo para alternar tela cheia de forma natural
  spotlightVideo.addEventListener('dblclick', () => {
    btnSpotlightFullscreen.click();
  });

  // Picture-in-Picture
  if (!document.pictureInPictureEnabled) {
    btnSpotlightPip.style.display = 'none';
  } else {
    btnSpotlightPip.addEventListener('click', async () => {
      try {
        if (document.pictureInPictureElement) {
          await document.exitPictureInPicture();
        } else if (spotlightVideo.srcObject) {
          await spotlightVideo.requestPictureInPicture();
        }
      } catch (err) {
        console.warn('Erro ao alternar Picture-in-Picture:', err);
      }
    });
  }

  // ========================================================
  // CONTROLE AUTOMÁTICO DE VISIBILIDADE (AUTO-HIDE HOVER/IDLE)
  // ========================================================
  let hideControlsTimer = null;
  const INACTIVITY_DELAY = 2500; // 2,5 segundos

  function showControls() {
    spotlightPlayerWrapper.classList.add('user-active');
    spotlightPlayerWrapper.classList.remove('hide-cursor');

    clearTimeout(hideControlsTimer);
    hideControlsTimer = setTimeout(() => {
      // Se o usuário estiver interagindo (mouse em cima dos controles ou arrastando o slider), mantém visível
      if (
        document.activeElement === spotlightVolumeSlider ||
        spotlightControls.matches(':hover') ||
        spotlightControls.classList.contains('interacting')
      ) {
        return;
      }
      spotlightPlayerWrapper.classList.remove('user-active');
      if (document.fullscreenElement) {
        spotlightPlayerWrapper.classList.add('hide-cursor');
      }
    }, INACTIVITY_DELAY);
  }

  function hideControlsImmediately() {
    clearTimeout(hideControlsTimer);
    if (!spotlightControls.matches(':hover') && !spotlightControls.classList.contains('interacting')) {
      spotlightPlayerWrapper.classList.remove('user-active');
      spotlightPlayerWrapper.classList.remove('hide-cursor');
    }
  }

  spotlightPlayerWrapper.addEventListener('mousemove', showControls);
  spotlightPlayerWrapper.addEventListener('mouseenter', showControls);
  spotlightPlayerWrapper.addEventListener('mouseleave', hideControlsImmediately);
  spotlightPlayerWrapper.addEventListener('click', showControls);

  // Evita esconder enquanto o usuário estiver arrastando a barra de volume
  spotlightVolumeSlider.addEventListener('mousedown', () => {
    spotlightControls.classList.add('interacting');
  });
  window.addEventListener('mouseup', () => {
    spotlightControls.classList.remove('interacting');
    showControls();
  });

  // ========================================================
  // CONTROLE DE COMPARTILHAMENTO DE TELA
  // ========================================================

  // Botão CTA no Estado Vazio
  if (btnEmptyStartShare) {
    btnEmptyStartShare.addEventListener('click', () => {
      btnToggleShare.click();
    });
  }

  // Alternar Barra Lateral / Modo Cinema (Edge Panel)
  function updateEdgeTabState(isCollapsed) {
    if (!btnSidebarEdgeTab) return;
    btnSidebarEdgeTab.classList.toggle('collapsed', isCollapsed);
    btnSidebarEdgeTab.title = isCollapsed ? 'Expandir menu lateral' : 'Ocultar menu lateral';
    btnSidebarEdgeTab.setAttribute('aria-label', isCollapsed ? 'Expandir menu lateral' : 'Ocultar menu lateral');
  }

  function toggleSidebar() {
    if (!sidebarStreams) return;
    const isCollapsed = sidebarStreams.classList.toggle('sidebar-collapsed');
    updateEdgeTabState(isCollapsed);
    try {
      localStorage.setItem('stream_literal_sidebar_collapsed', isCollapsed ? '1' : '0');
    } catch (_) {}
  }

  if (btnSidebarEdgeTab) {
    btnSidebarEdgeTab.addEventListener('click', toggleSidebar);
  }

  // Restaura preferência salva da barra lateral
  try {
    if (localStorage.getItem('stream_literal_sidebar_collapsed') === '1') {
      sidebarStreams?.classList.add('sidebar-collapsed');
      updateEdgeTabState(true);
    }
  } catch (_) {}

  btnToggleShare.addEventListener('click', async () => {
    if (!webrtc) return;

    if (webrtc.isSharingScreen) {
      webrtc.stopScreenShare();
    } else {
      // Inicia transmissão de tela com proteção inteligente (Discord silenciado automaticamente na tela inteira)
      await webrtc.startScreenShare(activePeers, ['discord.exe', 'stream-literal.exe']);
    }
  });

  function handleStreamingStateChanged(isSharing) {
    if (isSharing) {
      btnToggleShare.classList.add('streaming-active');
      iconStartShare.style.display = 'none';
      iconStopShare.style.display = 'block';
      btnToggleShareText.textContent = 'Parar Compartilhamento';

      // Proteção contra eco mútuo (Opção A): silencia stream que o usuário estiver assistindo
      if (pinnedPeerId && pinnedPeerId !== socket?.id && spotlightVideo && spotlightVideo.srcObject) {
        spotlightVideo.muted = true;
        if (spotlightAudioIndicator) {
          spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill" title="Silenciado automaticamente para evitar loop de áudio com a sua própria transmissão">🔇 Áudio pausado (você está transmitindo • evita loop de eco)</span>';
        }
        if (iconVolumeHigh) iconVolumeHigh.style.display = 'none';
        if (iconVolumeMuted) iconVolumeMuted.style.display = 'block';
      }
    } else {
      btnToggleShare.classList.remove('streaming-active');
      iconStartShare.style.display = 'block';
      iconStopShare.style.display = 'none';
      btnToggleShareText.textContent = 'Compartilhar Tela';

      // Restaura áudio da stream assistida se o volume não estiver zerado
      if (pinnedPeerId && pinnedPeerId !== socket?.id && spotlightVideo && spotlightVideo.srcObject) {
        const currentVol = parseFloat(spotlightVolumeSlider?.value || 1);
        if (currentVol > 0) {
          spotlightVideo.muted = false;
          spotlightVideo.volume = currentVol;
          if (iconVolumeHigh) iconVolumeHigh.style.display = 'block';
          if (iconVolumeMuted) iconVolumeMuted.style.display = 'none';
          if (spotlightAudioIndicator) {
            spotlightAudioIndicator.innerHTML = '<span class="audio-status-pill">🔊 Áudio ativo</span>';
          }
        }
      }
    }
  }

  // ========================================================
  // LISTA DE MEMBROS ONLINE
  // ========================================================

  function updateMembersList() {
    connectedCountBadge.textContent = activePeers.length;
    membersOnlineList.innerHTML = '';

    activePeers.forEach((peer) => {
      const li = document.createElement('li');
      li.className = 'member-item';

      const left = document.createElement('div');
      left.className = 'member-left';

      const dot = document.createElement('span');
      dot.className = 'member-dot';

      const label = document.createElement('span');
      label.className = 'member-label';
      label.textContent = '@' + peer.user.username + (peer.socketId === socket?.id ? ' (Você)' : '');

      left.appendChild(dot);
      left.appendChild(label);
      li.appendChild(left);

      if (peer.isStreaming) {
        const liveBadge = document.createElement('span');
        liveBadge.className = 'member-streaming-badge';
        liveBadge.textContent = 'AO VIVO';
        li.appendChild(liveBadge);
      }

      membersOnlineList.appendChild(li);
    });
  }

  // ========================================================
  // MODAL DE ALTERAÇÃO DE SENHA PESSOAL
  // ========================================================

  btnOpenPasswordModal.addEventListener('click', () => {
    formChangePassword.reset();
    changePasswordStatus.textContent = '';
    passwordModal.style.display = 'flex';
  });

  btnClosePasswordModal.addEventListener('click', () => {
    passwordModal.style.display = 'none';
  });

  passwordModal.addEventListener('click', (e) => {
    if (e.target === passwordModal) {
      passwordModal.style.display = 'none';
    }
  });

  formChangePassword.addEventListener('submit', async (e) => {
    e.preventDefault();
    changePasswordStatus.className = 'status-msg';
    changePasswordStatus.textContent = 'Alterando senha...';

    const currentPassword = document.getElementById('current-password').value;
    const newPassword = document.getElementById('new-password').value;

    try {
      await API.changePassword(currentPassword, newPassword);
      changePasswordStatus.className = 'status-msg success';
      changePasswordStatus.textContent = '✅ Senha alterada com sucesso!';
      setTimeout(() => {
        passwordModal.style.display = 'none';
      }, 1500);
    } catch (err) {
      changePasswordStatus.className = 'status-msg error';
      changePasswordStatus.textContent = '❌ ' + err.message;
    }
  });

  // ========================================================
  // MODAL DE ADMINISTRAÇÃO DE USUÁRIOS
  // ========================================================

  btnAdminModal.addEventListener('click', () => {
    loadAdminUsersList();
    adminModal.style.display = 'flex';
  });

  btnCloseAdminModal.addEventListener('click', () => {
    adminModal.style.display = 'none';
  });

  adminModal.addEventListener('click', (e) => {
    if (e.target === adminModal) {
      adminModal.style.display = 'none';
    }
  });

  async function loadAdminUsersList() {
    try {
      const users = await API.listUsers();
      adminUsersListTbody.innerHTML = '';

      users.forEach((u) => {
        const tr = document.createElement('tr');

        // Usuário
        const tdName = document.createElement('td');
        tdName.innerHTML = `<strong>@${escapeHtml(u.username)}</strong>`;

        // Permissão
        const tdRole = document.createElement('td');
        tdRole.innerHTML = u.is_admin ? '<span style="color:var(--primary); font-weight:700;">Admin</span>' : 'Membro';

        // Data
        const tdDate = document.createElement('td');
        tdDate.textContent = new Date(u.created_at).toLocaleDateString('pt-BR');

        // Ações
        const tdAction = document.createElement('td');
        const actionsWrapper = document.createElement('div');
        actionsWrapper.style.display = 'flex';
        actionsWrapper.style.gap = '6px';

        // Botão para Redefinir Senha
        const btnResetPass = document.createElement('button');
        btnResetPass.className = 'btn btn-secondary btn-sm';
        btnResetPass.textContent = 'Nova Senha';
        btnResetPass.title = 'Definir uma nova senha para este usuário';
        btnResetPass.addEventListener('click', async () => {
          const newPass = prompt(`Digite a nova senha para o usuário "@${u.username}":`);
          if (newPass && newPass.trim().length >= 4) {
            try {
              await API.resetUserPassword(u.id, newPass.trim());
              alert(`✅ Senha de @${u.username} alterada com sucesso!`);
            } catch (err) {
              alert(err.message);
            }
          } else if (newPass !== null) {
            alert('A senha deve ter pelo menos 4 caracteres.');
          }
        });
        actionsWrapper.appendChild(btnResetPass);

        // Botão de Excluir (somente para outras contas)
        if (u.id !== currentUser.id) {
          const btnDel = document.createElement('button');
          btnDel.className = 'btn btn-danger btn-sm';
          btnDel.textContent = 'Excluir';
          btnDel.addEventListener('click', async () => {
            if (confirm(`Excluir permanentemente o usuário "@${u.username}"?`)) {
              try {
                await API.deleteUser(u.id);
                loadAdminUsersList();
              } catch (err) {
                alert(err.message);
              }
            }
          });
          actionsWrapper.appendChild(btnDel);
        }

        tdAction.appendChild(actionsWrapper);
        tr.appendChild(tdName);
        tr.appendChild(tdRole);
        tr.appendChild(tdDate);
        tr.appendChild(tdAction);
        adminUsersListTbody.appendChild(tr);
      });
    } catch (err) {
      console.error('Erro ao listar usuários:', err);
    }
  }

  formCreateUser.addEventListener('submit', async (e) => {
    e.preventDefault();
    createUserStatus.className = 'status-msg';
    createUserStatus.textContent = 'Cadastrando...';

    const username = document.getElementById('new-user-username').value.trim();
    const password = document.getElementById('new-user-password').value;
    const is_admin = document.getElementById('new-user-isadmin').checked;

    try {
      await API.createUser({ username, password, is_admin });
      createUserStatus.className = 'status-msg success';
      createUserStatus.textContent = '✅ Usuário criado com sucesso!';
      formCreateUser.reset();
      loadAdminUsersList();
      setTimeout(() => { createUserStatus.textContent = ''; }, 3000);
    } catch (err) {
      createUserStatus.className = 'status-msg error';
      createUserStatus.textContent = '❌ ' + err.message;
    }
  });

  function escapeHtml(str) {
    if (!str) return '';
    return str.replace(/[&<>'"]/g, 
      tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
    );
  }


  // ========================================================
  // VERSÃO DO APP E NOTIFICAÇÃO DO ATUALIZADOR (TAURI)
  // ========================================================
  async function initAppVersion() {
    let ver = 'v1.0.6';
    try {
      if (window.__TAURI__ && window.__TAURI__.core) {
        const nativeVer = await window.__TAURI__.core.invoke('get_app_version');
        if (nativeVer) ver = `v${nativeVer}`;
      }
    } catch (err) {
      console.warn('Erro ao obter versão nativa:', err);
    }
    const loginVerEl = document.getElementById('login-app-version');
    const sidebarVerEl = document.getElementById('sidebar-app-version');
    if (loginVerEl) loginVerEl.textContent = ver;
    if (sidebarVerEl) sidebarVerEl.textContent = ver;
  }

  function handleUpdaterEvent(payload) {
    if (!payload) return;

    if (payload.stage === 'downloading') {
      let toast = document.getElementById('updater-toast');
      if (!toast) {
        toast = document.createElement('div');
        toast.id = 'updater-toast';
        toast.className = 'updater-toast';
        document.body.appendChild(toast);
      }
      toast.innerHTML = `
        <div class="updater-toast-content">
          <div class="updater-spinner"></div>
          <div class="updater-texts">
            <div class="updater-title">Atualização encontrada (v${payload.version})</div>
            <div class="updater-desc">Baixando melhorias em segundo plano...</div>
          </div>
        </div>
      `;
      toast.classList.add('visible');
    } else if (payload.stage === 'ready') {
      const toast = document.getElementById('updater-toast');
      if (toast) toast.classList.remove('visible');

      const modal = document.getElementById('updater-modal');
      const modalVer = document.getElementById('updater-modal-ver');
      const countdownNum = document.getElementById('updater-countdown-num');
      const btnRestart = document.getElementById('btn-restart-now');

      if (modalVer) modalVer.textContent = `v${payload.version}`;
      if (modal) modal.style.display = 'flex';

      let secondsLeft = 6;
      const interval = setInterval(() => {
        secondsLeft--;
        if (countdownNum) countdownNum.textContent = secondsLeft;
        if (secondsLeft <= 0) {
          clearInterval(interval);
        }
      }, 1000);

      if (btnRestart) {
        btnRestart.onclick = () => {
          clearInterval(interval);
          btnRestart.disabled = true;
          btnRestart.querySelector('span').textContent = 'Reiniciando...';
          if (window.__TAURI__ && window.__TAURI__.core) {
            window.__TAURI__.core.invoke('restart_app').catch(err => {
              console.warn('restart_app:', err);
              window.location.reload();
            });
          } else {
            window.location.reload();
          }
        };
      }
    } else if (payload.stage === 'error') {
      const toast = document.getElementById('updater-toast');
      if (toast) toast.classList.remove('visible');
    }
  }

  if (window.__TAURI__ && window.__TAURI__.event) {
    window.__TAURI__.event.listen('updater:status', (event) => {
      if (event && event.payload) {
        handleUpdaterEvent(event.payload);
      }
    });
  }

  
  // ========================================================
  // MODO TV (LEANBACK / 10-FOOT UI PARA SMART TVS)
  // ========================================================
  const TVMode = {
    isTV: false,
    focusedIndex: 0,
    hudTimer: null,

    init() {
      const ua = (navigator.userAgent || '').toLowerCase();
      const isTVUA = /smart[-_]?tv|tizen|web0s|webos|googletv|appletv|android tv|firetv|pov_tv|netcast|viera|bravia|large screen|aftt|aftm|playstation|xbox/i.test(ua);
      const urlParams = new URLSearchParams(window.location.search);
      const forceTV = urlParams.has('tv') || urlParams.get('modo') === 'tv';
      const forceNoTV = urlParams.get('tv') === '0';
      const savedTV = localStorage.getItem('stream_literal_tv_mode') === 'true';

      if (forceNoTV) {
        this.setTVMode(false);
      } else if (forceTV || savedTV || isTVUA || document.documentElement.classList.contains('tv-mode')) {
        this.setTVMode(true);
      } else {
        this.updateButtonsUI();
      }

      // Preenche usuário salvo
      const savedUser = localStorage.getItem('stream_literal_saved_user');
      const userInput = document.getElementById('username');
      if (savedUser && userInput && !userInput.value) {
        userInput.value = savedUser;
      }

      this.setupListeners();
      console.log('📺 [TVMode] Inicializado com sucesso. Status:', this.isTV ? 'ATIVO' : 'DESATIVADO');
    },

    setTVMode(active) {
      this.isTV = active;
      try {
        localStorage.setItem('stream_literal_tv_mode', active ? 'true' : 'false');
      } catch (e) {}

      if (active) {
        document.documentElement.classList.add('tv-mode');
        document.body.classList.add('tv-mode');
        this.showHUD();
      } else {
        document.documentElement.classList.remove('tv-mode');
        document.body.classList.remove('tv-mode', 'tv-hud-visible', 'hide-cursor');
      }

      this.updateButtonsUI();
      this.updateSwitcher();

      if (pinnedPeerId && activeStreams.has(pinnedPeerId)) {
        const streamData = activeStreams.get(pinnedPeerId);
        this.onStreamPinned(pinnedPeerId, streamData.user);
      }
    },

    updateButtonsUI() {
      const loginText = document.getElementById('tv-mode-login-text');
      const navText = document.getElementById('tv-mode-nav-text');
      const btnLoginTV = document.getElementById('btn-toggle-tv-mode-login');
      const btnNavTV = document.getElementById('btn-toggle-tv-mode');

      if (loginText) loginText.textContent = this.isTV ? 'Modo TV: Ativo ✓' : 'Modo TV';
      if (navText) navText.textContent = this.isTV ? 'Sair do Modo TV' : 'Modo TV';

      if (btnLoginTV) {
        btnLoginTV.style.borderColor = this.isTV ? '#6366f1' : '';
        btnLoginTV.style.background = this.isTV ? 'rgba(99, 102, 241, 0.25)' : '';
      }
      if (btnNavTV) {
        btnNavTV.style.borderColor = this.isTV ? '#6366f1' : '';
        btnNavTV.style.background = this.isTV ? 'rgba(99, 102, 241, 0.25)' : '';
      }
    },

    toggle() {
      this.setTVMode(!this.isTV);
      showNotice(
        this.isTV
          ? '📺 Modo TV Ativado: Use as setas [ ◄ / ► ] do controle para alternar as transmissões!'
          : '💻 Modo Desktop Restaurado',
        'info'
      );
    },

    setupListeners() {
      // Botão na tela de login
      const btnLoginTV = document.getElementById('btn-toggle-tv-mode-login');
      if (btnLoginTV) {
        btnLoginTV.onclick = (e) => {
          e.preventDefault();
          this.toggle();
        };
      }

      // Botão no menu superior
      const btnNavTV = document.getElementById('btn-toggle-tv-mode');
      if (btnNavTV) {
        btnNavTV.onclick = (e) => {
          e.preventDefault();
          this.toggle();
        };
      }

      // Botão de sair no banner da TV
      const btnExitTV = document.getElementById('tv-btn-exit');
      if (btnExitTV) {
        btnExitTV.onclick = (e) => {
          e.preventDefault();
          this.setTVMode(false);
        };
      }

      // Desbloqueio de áudio em Smart TVs
      const btnUnlockAudio = document.getElementById('tv-btn-unlock-audio');
      if (btnUnlockAudio) {
        btnUnlockAudio.onclick = () => this.unlockAudio();
      }

      // Movimento do mouse ou cursor na TV exibe o HUD
      window.addEventListener('mousemove', () => {
        if (this.isTV) this.showHUD();
      });
      window.addEventListener('click', () => {
        if (this.isTV) this.showHUD();
      });

      // Atalhos de teclado e D-Pad do controle remoto
      window.addEventListener('keydown', (e) => this.handleKeyDown(e));
    },

    showHUD() {
      if (!this.isTV) return;
      document.body.classList.add('tv-hud-visible');
      document.body.classList.remove('hide-cursor');

      clearTimeout(this.hudTimer);
      this.hudTimer = setTimeout(() => {
        if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
        document.body.classList.remove('tv-hud-visible');
        document.body.classList.add('hide-cursor');
      }, 4000);
    },

    getActivePeersList() {
      return Array.from(activeStreams.keys());
    },

    onStreamPinned(peerId, user) {
      if (!this.isTV) return;
      const peers = this.getActivePeersList();
      const idx = peers.indexOf(peerId);
      const total = peers.length;

      const tvNum = document.getElementById('tv-channel-num');
      const tvName = document.getElementById('tv-streamer-name');
      const tvAudio = document.getElementById('tv-audio-pill');

      if (tvNum) tvNum.textContent = 'CANAL ' + (idx >= 0 ? idx + 1 : 1) + '/' + (total || 1);
      if (tvName) tvName.textContent = '@' + (user?.username || 'streamer');
      
      const streamData = activeStreams.get(peerId);
      const hasAudio = streamData?.stream?.getAudioTracks().length > 0;
      if (tvAudio) {
        tvAudio.textContent = hasAudio ? '🔊 Áudio Ativo' : '🔇 Sem Áudio';
      }

      this.checkAudioAutoplay();
      this.updateSwitcher();
      this.showHUD();
    },

    onResetSpotlight() {
      if (!this.isTV) return;
      const tvNum = document.getElementById('tv-channel-num');
      const tvName = document.getElementById('tv-streamer-name');
      if (tvNum) tvNum.textContent = 'CANAL 0/0';
      if (tvName) tvName.textContent = 'Aguardando Transmissão';
      this.updateSwitcher();
    },

    checkAudioAutoplay() {
      if (!this.isTV || !spotlightVideo) return;
      const overlay = document.getElementById('tv-audio-unlock-overlay');
      if (spotlightVideo.muted && spotlightVideo.srcObject && !webrtc?.isSharingScreen) {
        spotlightVideo.muted = false;
        spotlightVideo.play().catch(() => {
          spotlightVideo.muted = true;
          if (overlay) overlay.style.display = 'flex';
        });
      } else if (overlay) {
        overlay.style.display = 'none';
      }
    },

    unlockAudio() {
      if (spotlightVideo) {
        spotlightVideo.muted = false;
        spotlightVideo.play().catch(() => {});
      }
      const overlay = document.getElementById('tv-audio-unlock-overlay');
      if (overlay) overlay.style.display = 'none';
      showNotice('🔊 Áudio liberado com sucesso!', 'success');
    },

    updateSwitcher() {
      const container = document.getElementById('tv-stream-cards-track');
      const badge = document.getElementById('tv-active-count-badge');
      if (!container) return;

      const entries = Array.from(activeStreams.entries());
      if (badge) {
        badge.textContent = entries.length + ' ao vivo';
      }

      container.innerHTML = '';
      if (entries.length === 0) {
        container.innerHTML = '<div style="padding: 16px; color: #94a3b8; font-size: 0.95rem;">Nenhuma transmissão ativa no momento. Assim que alguém transmitir, o canal aparecerá aqui.</div>';
        return;
      }

      entries.forEach(([peerId, data], index) => {
        const { stream, user } = data;
        const isCurrent = (peerId === pinnedPeerId);

        const card = document.createElement('div');
        card.className = 'tv-stream-card ' + (isCurrent ? 'tv-card-active' : '') + ' ' + (index === this.focusedIndex ? 'tv-card-focused' : '');
        card.tabIndex = 0;
        card.dataset.peerId = peerId;
        card.dataset.index = index;

        // Top Tag
        const topBar = document.createElement('div');
        topBar.className = 'tv-stream-card-top';
        topBar.innerHTML = '<span class="tv-card-channel-tag">CANAL ' + (index + 1) + '</span><span class="live-pill" style="font-size: 0.68rem; padding: 2px 7px;">AO VIVO</span>';
        card.appendChild(topBar);

        // Mini preview video
        const video = document.createElement('video');
        video.autoplay = true;
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;
        card.appendChild(video);

        // Overlay & Content
        const overlay = document.createElement('div');
        overlay.className = 'tv-stream-card-overlay';
        card.appendChild(overlay);

        const content = document.createElement('div');
        content.className = 'tv-stream-card-content';
        content.innerHTML = '<div class="tv-stream-card-name">@' + (user?.username || 'streamer') + '</div><div class="tv-card-status-label">' + (isCurrent ? '★ ASSISTINDO AGORA' : 'Pressione [OK] para sintonizar') + '</div>';
        card.appendChild(content);

        card.addEventListener('click', () => {
          this.focusedIndex = index;
          pinStream(peerId);
          this.showHUD();
        });

        container.appendChild(card);
      });
    },

    switchChannel(delta) {
      const peers = this.getActivePeersList();
      if (peers.length <= 1) return;

      let currentIdx = peers.indexOf(pinnedPeerId);
      if (currentIdx === -1) currentIdx = 0;

      let nextIdx = (currentIdx + delta + peers.length) % peers.length;
      this.focusedIndex = nextIdx;
      pinStream(peers[nextIdx]);
      this.showHUD();
    },

    handleKeyDown(e) {
      if (e.target && e.target.tagName === 'INPUT') return;

      // Tecla 'T' alterna Modo TV
      if (e.key === 't' || e.key === 'T') {
        e.preventDefault();
        this.toggle();
        return;
      }

      if (!this.isTV) return;

      const peers = this.getActivePeersList();

      // Setas Esquerda / Direita: Troca direta de canal (estilo TV)
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        this.switchChannel(-1);
        return;
      }

      if (e.key === 'ArrowRight') {
        e.preventDefault();
        this.switchChannel(1);
        return;
      }

      // Setas Cima / Baixo: Alterna volume ou reexibe OSD
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (spotlightVolumeSlider) {
          spotlightVolumeSlider.value = Math.min(1, parseFloat(spotlightVolumeSlider.value) + 0.1);
          spotlightVolumeSlider.dispatchEvent(new Event('input'));
        }
        this.showHUD();
        return;
      }

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (spotlightVolumeSlider) {
          spotlightVolumeSlider.value = Math.max(0, parseFloat(spotlightVolumeSlider.value) - 0.1);
          spotlightVolumeSlider.dispatchEvent(new Event('input'));
        }
        this.showHUD();
        return;
      }

      // Enter ou Barra de Espaço: Libera áudio ou confirma canal
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const overlay = document.getElementById('tv-audio-unlock-overlay');
        if (overlay && overlay.style.display !== 'none') {
          this.unlockAudio();
          return;
        }
        if (peers.length > 0) {
          pinStream(peers[this.focusedIndex % peers.length]);
        }
        this.showHUD();
        return;
      }

      // Tecla M: Mudo
      if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        const muteBtn = document.getElementById('btn-spotlight-mute');
        if (muteBtn) muteBtn.click();
        this.showHUD();
        return;
      }

      // Teclas numéricas 1 a 9: Sintoniza canal direto
      if (e.key >= '1' && e.key <= '9') {
        const targetIdx = parseInt(e.key, 10) - 1;
        if (peers[targetIdx]) {
          e.preventDefault();
          this.focusedIndex = targetIdx;
          pinStream(peers[targetIdx]);
          this.showHUD();
        }
        return;
      }
    }
  };

  TVMode.init();
  initAppVersion();

  // Início
  init();
});
