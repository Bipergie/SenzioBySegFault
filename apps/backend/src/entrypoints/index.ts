// Points d'entrée : routes REST Fastify et handlers Socket.IO.
export { createAuthenticate, bearerToken, type Authenticate, type UserContext } from './authenticate.js';
export { callRoutes } from './call-routes.js';
export { conversationRoutes, type ConversationRoutesOptions } from './conversations-routes.js';
export { fileRoutes } from './file-routes.js';
export { identityRoutes } from './identity-routes.js';
export { registerRestAuth } from './rest-auth.js';
export { registerSocketAuth, socketAuth } from './socket-auth.js';
export {
  conversationRoom,
  registerSocketHandlers,
  userRoom,
  type SocketHandlersOptions,
} from './socket-handlers.js';
export { createTokenVerifier, AuthError, REQUIRED_SCOPE, type TokenVerifier } from './token-verifier.js';
