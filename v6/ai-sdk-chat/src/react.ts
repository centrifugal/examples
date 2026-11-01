import { useEffect, useMemo, useState } from 'react';
import { Chat, useChat } from '@ai-sdk/react';
import type { Centrifuge } from 'centrifuge';
import type { UIMessage } from 'ai';
import { CentrifugoChatTransport, ChatSession, syncChat, type ChatBackend } from './client.js';

export interface UseStreamChatOptions {
  centrifuge: Centrifuge;
  /** Keep it stable (module scope or useMemo): a new object reopens the chat. */
  backend: ChatBackend;
  chatId: string;
  namespace?: string;
}

/**
 * useChat for a chat streamed over Centrifugo: the answer survives reloads
 * and network drops, every tab and device of the chat shows it live, and
 * stop() cancels generation for everyone.
 */
export function useStreamChat<M extends UIMessage = UIMessage>({ centrifuge, backend, chatId, namespace }: UseStreamChatOptions) {
  const [opened, setOpened] = useState<{ session: ChatSession; chat: Chat<M> } | undefined>();
  const [loadError, setLoadError] = useState<Error | undefined>();

  useEffect(() => {
    let closed = false;
    let unsync = () => {};
    const session = new ChatSession(centrifuge, backend, chatId, { namespace });
    setOpened(undefined);
    session.open().then(
      () => {
        if (closed) return;
        // Managed here, not by useChat: useChat stops the chats it owns on
        // unmount, which would cancel the answer for every device.
        const chat = new Chat<M>({ id: chatId, transport: new CentrifugoChatTransport<M>(session), messages: [...session.messages] as M[] });
        unsync = syncChat(session, {
          get messages() {
            return chat.messages;
          },
          setMessages: (m) => (chat.messages = m),
          resumeStream: () => chat.resumeStream(),
        });
        if (session.activeRunId) void chat.resumeStream();
        setOpened({ session, chat });
      },
      (e) => !closed && setLoadError(e),
    );
    return () => {
      closed = true;
      unsync();
      session.close();
    };
  }, [centrifuge, backend, chatId, namespace]);

  const placeholder = useMemo(() => new Chat<M>({ id: `${chatId}:loading` }), [chatId]);
  const helpers = useChat<M>({ chat: opened?.chat ?? placeholder });
  return {
    ...helpers,
    loading: !opened && !loadError,
    error: helpers.error ?? loadError,
    /** Cancels generation for every device, not only this tab's stream. */
    stop: async () => {
      await opened?.session.cancel();
      await helpers.stop();
    },
    session: opened?.session,
  };
}
