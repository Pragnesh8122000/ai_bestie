import { useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { useChatStore } from '../stores/chatStore';
import { usePersonaStore } from '../stores/personaStore';
import { stabilizePartialMarkdown } from '../utils/markdown';
import { getArchetypeDisplayName } from '../utils/persona';
import { clock } from '../utils/time';
import MessageContent from './MessageContent';
import VoiceOrb from './VoiceOrb';

const STATUS_LABEL: Record<'idle' | 'thinking' | 'speaking' | 'listening', string> = {
  idle: '· on the line ·',
  listening: '· listening ·',
  thinking: '· thinking ·',
  speaking: '· speaking ·',
};

const SUGGESTED_PROMPTS = [
  'What should I do tonight?',
  "I'm feeling stuck...",
  'Tell me something fun',
];

export default function ChatWindow() {
  const {
    activeConversation,
    avatarState,
    isStreaming,
    streamingContent,
    sendMessage,
    isLoadingConversation,
    error,
    openDefaultConversation,
  } = useChatStore();
  const { personas, archetypes, fetchArchetypes } = usePersonaStore();
  const messagesEndRef = useRef<HTMLDivElement>(null);

  const persona = personas.find((p) => p.id === activeConversation?.personaId);
  const archetypeLabel = persona
    ? getArchetypeDisplayName(persona.archetype, archetypes)
    : undefined;

  useEffect(() => {
    fetchArchetypes();
  }, [fetchArchetypes]);

  useEffect(() => {
    // Smooth scrolling restarted on every token never catches up.
    messagesEndRef.current?.scrollIntoView({ behavior: isStreaming ? 'auto' : 'smooth' });
  }, [activeConversation?.messages, streamingContent, isStreaming]);

  // The error toast dismisses itself, so remember that loading failed: without
  // a retry the page would sit on "connecting" until reloaded.
  const [loadFailed, setLoadFailed] = useState(false);
  useEffect(() => {
    if (activeConversation) setLoadFailed(false);
    else if (error) setLoadFailed(true);
  }, [activeConversation, error]);

  if (!activeConversation) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6">
        <p className="font-mono text-xs uppercase tracking-[0.2em] text-linen-dim">
          {isLoadingConversation ? '· loading ·' : '· connecting ·'}
        </p>
        {!isLoadingConversation && loadFailed && (
          <button
            type="button"
            onClick={() => void openDefaultConversation()}
            className="rounded-full border border-ember px-4 py-2 text-sm text-ember"
          >
            Retry connection
          </button>
        )}
      </div>
    );
  }

  const messages = activeConversation.messages || [];
  const showEmpty = messages.length === 0 && !isStreaming;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* Call stage — larger orb, more presence */}
      <div className="flex flex-col items-center gap-3 px-4 pt-6 pb-4 sm:pt-10 sm:pb-6">
        <VoiceOrb state={avatarState} size={220} showGlow />
        <div className="mt-3 text-center">
          <p className="font-display text-3xl font-semibold text-linen sm:text-4xl">
            {persona?.name || 'Sam'}
          </p>
          {archetypeLabel && (
            <p className="mt-1 font-mono text-[11px] uppercase tracking-[0.18em] text-linen-dim/70">
              {archetypeLabel}
            </p>
          )}
          <p className="mt-2 font-mono text-[12px] uppercase tracking-[0.22em] text-linen-dim">
            {STATUS_LABEL[avatarState]}
          </p>
        </div>
      </div>

      {/* Transcript — min-h-0 is load-bearing: without it this flex child
          refuses to shrink below its content height, so overflow-y-auto
          never kicks in and older messages become unreachable. */}
      <div className="min-h-0 flex-1 overflow-y-auto px-4 sm:px-8">
        {showEmpty && (
          <div className="flex h-full min-h-[200px] flex-col items-center justify-center gap-6">
            <p className="max-w-sm text-center font-display text-lg italic text-linen-dim">
              Sam's here. Say something — out loud or typed.
            </p>
            <motion.div
              className="flex flex-wrap justify-center gap-2"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, ease: 'easeOut' }}
            >
              {SUGGESTED_PROMPTS.map((s, i) => (
                <motion.button
                  key={s}
                  onClick={() => sendMessage(s)}
                  disabled={isStreaming}
                  initial={{ opacity: 0, scale: 0.95 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ delay: i * 0.1, duration: 0.3 }}
                  whileHover={{ scale: 1.05, borderColor: 'var(--color-ember)' }}
                  whileTap={{ scale: 0.98 }}
                  className="rounded-full border border-clay bg-clay/30 px-4 py-2 text-xs text-linen-dim transition-colors hover:text-ember disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:scale-100"
                >
                  {s}
                </motion.button>
              ))}
            </motion.div>
          </div>
        )}

        <div className="flex flex-1 flex-col items-center">
          <div className="w-full max-w-3xl space-y-5 px-4">
            {messages.map((msg, i) => {
              const isYou = msg.role === 'user';
              const time = clock(msg.timestamp);
              return (
                <motion.div
                  key={msg._id || i}
                  initial={{ opacity: 0, y: 20 }}
                  animate={{ opacity: 1, y: 0 }}
                  transition={{ duration: 0.35, ease: 'easeOut' }}
                  className={`flex ${isYou ? 'justify-end' : 'justify-start'}`}
                >
                  {isYou ? (
                    <div className="max-w-[85%] rounded-[18px] border border-line/40 bg-clay/50 px-4 py-2.5 sm:max-w-[75%]">
                      <span className="mb-1 block font-mono text-[10px] tracking-[0.12em] text-linen-dim/50">
                        {time || 'you'}
                      </span>
                      {/* Users type prose, not Markdown — rendering their `*`
                          as emphasis would silently rewrite what they said.
                          `whitespace-pre-wrap` keeps their own line breaks. */}
                      <p className="whitespace-pre-wrap break-words text-[15px] leading-[1.5] text-linen">
                        {msg.content}
                      </p>
                    </div>
                  ) : (
                    <div className="min-w-0 max-w-[85%] border-l-2 border-ember/60 py-0.5 pl-4 sm:max-w-[75%]">
                      <div className="mb-1 flex items-baseline gap-2">
                        <span className="font-mono text-[10px] tracking-[0.12em] text-linen-dim/50">
                          {(persona?.name || 'sam').toLowerCase()}
                          {archetypeLabel ? ` · ${archetypeLabel.toLowerCase()}` : ''}
                        </span>
                        <span className="font-mono text-[10px] tracking-[0.12em] text-linen-dim/50">
                          {time || 'now'}
                        </span>
                      </div>
                      <MessageContent content={msg.content} />
                    </div>
                  )}
                </motion.div>
              );
            })}

            {/* Live streaming turn */}
            {isStreaming && (
              <motion.div
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.35, ease: 'easeOut' }}
                className="flex justify-start"
              >
                <div className="min-w-0 max-w-[85%] border-l-2 border-ember/60 py-0.5 pl-4 sm:max-w-[75%]">
                  <div className="mb-1 flex items-baseline gap-2">
                    <span className="font-mono text-[10px] tracking-[0.12em] text-linen-dim/50">
                      {(persona?.name || 'sam').toLowerCase()}
                      {archetypeLabel ? ` · ${archetypeLabel.toLowerCase()}` : ''}
                    </span>
                    <span className="font-mono text-[10px] tracking-[0.12em] text-linen-dim/50">
                      now
                    </span>
                  </div>
                  {streamingContent ? (
                    <MessageContent content={stabilizePartialMarkdown(streamingContent)}>
                      <span className="stream-caret" />
                    </MessageContent>
                  ) : (
                    <span className="typing-dots" aria-label="typing">
                      <span />
                      <span />
                      <span />
                    </span>
                  )}
                </div>
              </motion.div>
            )}
            <div ref={messagesEndRef} className="h-4" />
          </div>
        </div>
      </div>
    </div>
  );
}
