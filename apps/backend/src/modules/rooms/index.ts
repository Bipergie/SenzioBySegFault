// Module Salons et messages — membres, historique
// Interface publique du module : seul fichier importable par les autres modules.
export {
  canManageGroup,
  canPost,
  canRead,
  getConversationAccess,
  getPrivateCallPeer,
  getVisibleMessage,
  isGroupOwner,
  visibleMessageCondition,
  type ConversationAccess,
  type ConversationType,
  type GroupRole,
  type VisibleMessage,
} from './access.js';
export {
  ConversationError,
  createConversation,
  getConversation,
  listConversations,
  listMessages,
  type ConversationJson,
  type CreateConversationInput,
  type ListConversationsParams,
  type ListMessagesParams,
} from './conversations.js';
export {
  getContactIds,
  getConversationMemberIds,
  MAX_MESSAGE_FILES,
  MAX_MESSAGE_LENGTH,
  sendMessage,
  setReaction,
  type SendMessageInput,
} from './messages.js';

export { addGroupMembers, changeGroupRole, listGroupMembers, removeGroupMember, renameGroup, transferGroup } from './groups.js';
export { getFollow, updateFollow, type FollowUpdate } from './follow.js';
