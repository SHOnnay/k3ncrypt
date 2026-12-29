import { addressKey } from '../security/addressKey';
import { admitSocket, clientAddress } from './socketLimits';
import { Server, Socket } from "socket.io";
import connectionListener from "./listeners";
import { allowedCorsOrigins, socketOriginAdmission } from '../security/cors';
import { markRelayReady } from '../operations/status';
import { operationalLog } from '../operations/logger';
import { installMaintenanceSocketGuards } from '../operations/maintenanceGate';

export interface CustomSocket extends Socket {
  userID: string,
  channelID: string,
  deviceId?: string,
  accountIdentityReference?: string
  deviceTrustEpoch?: number
  protocolFeatures?: string[]
  muxConnectionGeneration?: string
  muxSubscriptions?: Map<string, import('./multiplexed').MuxRoomSubscription>
}

/** Opaque, versioned envelope — the server never inspects its contents. */
export type WireEnvelope = { version: number, strategy: string, data: unknown };

let io: Server = null;
export enum SOCKET_TOPIC {
  CHAT_MESSAGE = 'chat-message',
  LIMIT_REACHED = 'limit-reached',
  ON_ALICE_JOIN = 'on-alice-join',
  DELIVERED = 'delivered',
  NOT_ACCEPTED = 'not-accepted',
  ON_ALICE_DISCONNECTED = 'on-alice-disconnect',
  MESSAGE = 'message',
  WEBRTC_SESSION_DESCRIPTION = 'webrtc-session-description'
}

type emitDataTypes = {
  // `sender`/`id`/`timestamp` are assigned by the server from the
  // authenticated socket, never taken from client input. `envelope` is
  // opaque — the server relays it verbatim.
  [SOCKET_TOPIC.CHAT_MESSAGE]: { id: string, timestamp: number, sender: string, envelope: WireEnvelope, claimId?: string },
  [SOCKET_TOPIC.LIMIT_REACHED]: null,
  [SOCKET_TOPIC.DELIVERED]: string | number,
  [SOCKET_TOPIC.NOT_ACCEPTED]: string,
  [SOCKET_TOPIC.ON_ALICE_DISCONNECTED]: null,
  // No key material is exchanged any more — this is purely a presence signal.
  [SOCKET_TOPIC.ON_ALICE_JOIN]: { protocolFeatures: string[] },
  [SOCKET_TOPIC.MESSAGE]: string,
  [SOCKET_TOPIC.WEBRTC_SESSION_DESCRIPTION]: { envelope: WireEnvelope },
  [key: string]: unknown,
}

/** Bounds the size of any single socket.io packet at the transport level, ahead of any application-level checks. */
const MAX_HTTP_BUFFER_SIZE = 64 * 1024;

export const initSocket = (server) => {
  if (io) {
    return io;
  }

  io = new Server(server, {
    allowRequest: socketOriginAdmission,
    allowEIO3: true,
    maxHttpBufferSize: MAX_HTTP_BUFFER_SIZE,
    cors: {
      origin: allowedCorsOrigins(),
      credentials: false,
    }
  });
  installMaintenanceSocketGuards(io);
  // M3e: at most MAX_SOCKETS_PER_ADDRESS concurrent sockets per client address.
  io.use((socket, next) => {
    const release = admitSocket(addressKey(clientAddress(socket.request)));
    if (!release) { next(new Error('Too many connections from this network.')); return; }
    socket.once('disconnect', release);
    next();
  });
  markRelayReady('messaging');
  operationalLog('info', 'messaging_relay_ready');

  // add listeners
  io.on("connection", (socket) => connectionListener(socket as CustomSocket, io));

  return io;
};

export const relayServer = (): Server | undefined => io ?? undefined;

export const socketEmit = <T extends keyof emitDataTypes>(topic: T, sid: string, data: emitDataTypes[T]): void => {
  const socket = io.sockets.sockets.get(sid);
  if (!socket) {
    operationalLog('warn', 'socket_receiver_unavailable');
    return;
  }
  socket.emit(topic as string, data);
};
