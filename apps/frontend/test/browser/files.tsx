import { render } from 'preact'
import { useState } from 'preact/hooks'
import { createChatApi } from '../../src/chat/chat-api.ts'
import type { Conversation, FileMeta, Message } from '../../src/chat/local-chat.ts'
import { MessageThread } from '../../src/chat/message-thread.tsx'

const api = createChatApi(new URL('/api/v1', location.href), async () => 'jeton-test')
const room: Conversation = {
  id: 'salon', type: 'groupe', titre: 'Test',
  creee_par_id: 'moi', creee_le: '2026-01-01T10:00:00Z', derniere_activite: '2026-01-01T10:00:00Z', non_lus: 0,
}
const noop = () => {}

function Fixture() {
  const [attachments, setAttachments] = useState<FileMeta[]>([])
  const [messages, setMessages] = useState<Message[]>([])
  function send() {
    setMessages([{
      id: 'message', auteur_id: 'moi', conversation_id: room.id, texte: null,
      envoye_le: room.creee_le, pieces_jointes: attachments,
    }])
    setAttachments([])
  }
  return <MessageThread conversation={room} people={{}} title="Test" myId="moi" messages={messages} draft=""
    jump={null} networkAvailable showDetails={false} loading={false} hasOlder={false} sendErrors={new Map()}
    typists={[]} realtimeConnected canSend mobileView="thread" api={api} attachments={attachments}
    onAttachmentsChange={setAttachments} onSend={send} onLoadOlder={noop} onRetry={noop} onDiscard={noop}
    onDraft={noop} onReply={noop} onReact={noop} onJump={noop} onBack={noop} onToggleDetails={noop} onCall={noop} />
}

render(<Fixture />, document.getElementById('app')!)
