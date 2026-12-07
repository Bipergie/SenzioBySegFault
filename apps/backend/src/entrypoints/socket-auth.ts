import type { FastifyBaseLogger } from 'fastify';
import type { Server, Socket } from 'socket.io';
import { bearerToken, type Authenticate, type UserContext } from './authenticate.js';
import { AuthError } from './token-verifier.js';

declare module 'socket.io' {
  interface SocketData {
    /** Défini une fois le handshake authentifié. */
    auth: UserContext;
  }
}

/**
 * Middleware Socket.IO : valide le jeton Entra au handshake (`auth.token`, ou à défaut
 * l'en-tête Authorization) et refuse la connexion sinon. Le client doit se reconnecter
 * avec un jeton renouvelé quand le sien arrive à échéance.
 */
export function socketAuth(authenticate: Authenticate, log?: Pick<FastifyBaseLogger, 'warn'>) {
  return async (socket: Socket, next: (err?: Error & { data?: unknown }) => void): Promise<void> => {
    const fromAuth = socket.handshake.auth?.token;
    const token =
      typeof fromAuth === 'string' ? fromAuth : bearerToken(socket.handshake.headers.authorization);
    try {
      socket.data.auth = await authenticate(token);
      next();
    } catch (err) {
      if (!(err instanceof AuthError)) {
        next(new Error('Erreur interne.'));
        return;
      }
      log?.warn({
        event: 'security.auth_denied', transport: 'socket.io', statusCode: err.statusCode, code: err.code,
      }, 'Connexion Socket.IO refusée.');
      const refus = new Error(err.message) as Error & { data?: unknown };
      refus.data = { statusCode: err.statusCode, code: err.code };
      next(refus);
    }
  };
}

export function registerSocketAuth(io: Server, authenticate: Authenticate, log: FastifyBaseLogger): void {
  io.use(socketAuth(authenticate, log));
}
