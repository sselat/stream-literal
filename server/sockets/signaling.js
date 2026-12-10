const { verifyToken } = require('../middleware/auth');

function serializePeer(peer) {
  return {
    socketId: peer.socketId,
    user: peer.user,
    isStreaming: peer.isStreaming,
    streamingSince: peer.streamingSince,
    watcherCount: peer.watchers ? peer.watchers.size : 0
  };
}

function setupSignaling(io) {
  // Store connected users: socketId -> { user, socketId, isStreaming, streamingSince, watchers: Set<socketId> }
  const activePeers = new Map();

  // Socket authentication middleware
  io.use((socket, next) => {
    const token = socket.handshake.auth?.token;
    if (!token) {
      return next(new Error('Autenticação necessária.'));
    }

    const decoded = verifyToken(token);
    if (!decoded) {
      return next(new Error('Token inválido ou expirado.'));
    }

    socket.user = decoded;
    next();
  });

  function removeWatcherFromAll(viewerSocketId, exceptStreamerId = null) {
    activePeers.forEach((peer, peerSocketId) => {
      if (peerSocketId === exceptStreamerId) return;
      if (peer.watchers && peer.watchers.delete(viewerSocketId)) {
        io.to(peerSocketId).emit('watcher-left', {
          viewerId: viewerSocketId
        });
        io.emit('watcher-count-updated', {
          streamerId: peerSocketId,
          watcherCount: peer.watchers.size
        });
      }
    });
  }

  io.on('connection', (socket) => {
    const user = socket.user;
    console.log(`🔌 [CONECTADO] @${user.username} entrou na sala [socket: ${socket.id}]`);

    const selfPeer = {
      socketId: socket.id,
      user,
      isStreaming: false,
      streamingSince: null,
      watchers: new Set()
    };
    activePeers.set(socket.id, selfPeer);

    // Notify the newly joined socket of current active peers and streams
    socket.emit('room-state', {
      selfId: socket.id,
      peers: Array.from(activePeers.values()).map(serializePeer)
    });

    // Notify all other clients that a new user joined
    socket.broadcast.emit('user-joined', {
      peer: serializePeer(selfPeer)
    });

    // Handle user starting a screen share
    socket.on('start-stream', () => {
      const peer = activePeers.get(socket.id);
      if (peer) {
        peer.isStreaming = true;
        peer.streamingSince = Date.now();
        peer.watchers.clear();
        console.log(`📺 [STREAM INICIADA] @${user.username} iniciou compartilhamento.`);
        io.emit('stream-started', {
          peerId: socket.id,
          streamerId: socket.id,
          user: peer.user,
          streamingSince: peer.streamingSince,
          watcherCount: 0
        });
      }
    });

    // Handle user stopping screen share
    socket.on('stop-stream', () => {
      const peer = activePeers.get(socket.id);
      if (peer && peer.isStreaming) {
        peer.isStreaming = false;
        peer.streamingSince = null;
        peer.watchers.clear();
        console.log(`⏹️ [STREAM FINALIZADA] @${user.username} encerrou compartilhamento.`);
        io.emit('stream-stopped', {
          peerId: socket.id,
          streamerId: socket.id
        });
      }
    });

    // Modelo Sob Demanda (estilo Discord): viewer solicita assistir a uma stream específica
    socket.on('watch-stream', ({ streamerId } = {}) => {
      if (!streamerId || streamerId === socket.id) return;
      const streamer = activePeers.get(streamerId);
      if (!streamer || !streamer.isStreaming) {
        return;
      }

      // Garante que o viewer saia de qualquer outra stream que estivesse assistindo antes
      removeWatcherFromAll(socket.id, streamerId);

      streamer.watchers.add(socket.id);
      console.log(`👀 [ASSISTINDO] @${user.username} começou a assistir @${streamer.user.username} (${streamer.watchers.size} espectador(es))`);

      io.to(streamerId).emit('watcher-joined', {
        viewerId: socket.id,
        viewerUser: socket.user
      });

      io.emit('watcher-count-updated', {
        streamerId,
        watcherCount: streamer.watchers.size
      });
    });

    // Viewer para de assistir uma stream específica (libera CPU/GPU/upload/TURN do streamer)
    socket.on('unwatch-stream', ({ streamerId } = {}) => {
      if (!streamerId) {
        removeWatcherFromAll(socket.id);
        return;
      }
      const streamer = activePeers.get(streamerId);
      if (streamer && streamer.watchers.delete(socket.id)) {
        console.log(`👋 [PAROU DE ASSISTIR] @${user.username} saiu da stream de @${streamer.user.username} (${streamer.watchers.size} espectador(es))`);
        io.to(streamerId).emit('watcher-left', {
          viewerId: socket.id
        });
        io.emit('watcher-count-updated', {
          streamerId,
          watcherCount: streamer.watchers.size
        });
      }
    });

    // WebRTC Signaling: Offer (Streamer -> Viewer)
    socket.on('webrtc-offer', ({ toPeerId, streamerId, offer }) => {
      io.to(toPeerId).emit('webrtc-offer', {
        fromPeerId: socket.id,
        streamerId: streamerId || socket.id,
        offer,
        fromUser: socket.user
      });
    });

    // WebRTC Signaling: Answer (Viewer -> Streamer)
    socket.on('webrtc-answer', ({ toPeerId, streamerId, answer }) => {
      io.to(toPeerId).emit('webrtc-answer', {
        fromPeerId: socket.id,
        streamerId: streamerId || toPeerId,
        answer
      });
    });

    // WebRTC Signaling: ICE Candidate
    socket.on('webrtc-ice-candidate', ({ toPeerId, streamerId, candidate }) => {
      io.to(toPeerId).emit('webrtc-ice-candidate', {
        fromPeerId: socket.id,
        streamerId: streamerId || socket.id,
        candidate
      });
    });

    // Disconnect
    socket.on('disconnect', (reason) => {
      // Notifica qualquer streamer que este usuário estava assistindo
      removeWatcherFromAll(socket.id);

      const peer = activePeers.get(socket.id);
      if (peer) {
        if (peer.isStreaming) {
          io.emit('stream-stopped', {
            peerId: socket.id,
            streamerId: socket.id
          });
        }
        activePeers.delete(socket.id);
        console.log(`🔌 [DESCONECTADO] @${user.username} saiu da sala [socket: ${socket.id}] (motivo: ${reason || 'desconhecido'})`);
        io.emit('user-left', {
          peerId: socket.id,
          user
        });
      }
    });
  });
}

module.exports = { setupSignaling };
