import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import api from '../services/api';
import { useAuth } from './AuthContext';
import { useVoice } from './VoiceContext';
import { useConversations } from './ConversationContext';

const AIContext = createContext(null);

export function useAI() {
  const ctx = useContext(AIContext);
  if (!ctx) throw new Error('useAI must be used inside <AIProvider>');
  return ctx;
}

const PREFERENCE_KEY = 'voxcode_modality_preference';

const GREETING = () => [
  {
    id: 'greeting',
    type: 'ai',
    content:
      "Hello! I'm VoxCode, your AI coding teacher. How can I help you today?",
    timestamp: new Date(),
    avatar: null,
  },
];

const QUICK_ACTION_PROMPTS = {
  learn: {
    teachingMode: 'learn',
    prompt: 'Teach me an interesting programming concept with a clear explanation.',
  },
  practice: {
    teachingMode: 'practice',
    prompt: 'Give me a small coding exercise to practice, with hints instead of the full solution.',
  },
  debug: {
    teachingMode: 'debug',
    prompt: 'I want to debug some code. Guide me on how to share it with you.',
  },
  quiz: {
    teachingMode: 'quiz',
    prompt: 'Quiz me with one question on programming fundamentals.',
  },
  interview: {
    teachingMode: 'interview',
    prompt: 'Start a mock technical interview and ask me your first question.',
  },
};

function applyPreference(recommended, preference) {
  const rec =
    recommended === 'text_voice' || recommended === 'both'
      ? 'text_voice'
      : recommended === 'voice'
        ? 'voice'
        : 'text';

  switch (preference) {
    case 'text':
      return 'text';
    case 'voice':
      return 'voice';
    case 'both':
      return 'text_voice';
    default:
      return rec;
  }
}

const uid = (prefix) =>
  `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

/**
 * Convert backend messages into the frontend message format used by MessageBubble.
 */
function serverMessagesToFrontend(serverMessages) {
  if (!Array.isArray(serverMessages)) return [];
  const placeholder = /^\s*\{\s*(message|title|reply|code)?\s*\}\s*$/i;
  return serverMessages
    .filter((m) => {
      const c = String(m.content || '').trim();
      // hide stored placeholder messages like "{message}", "{title}", "{}"
      if (placeholder.test(c) || c === '{}') return false;
      // also hide the " {} + example" corrupted message
      if (c.startsWith('{}') && c.length < 30) return false;
      return true;
    })
    .map((m, i) => ({
      id: `h-${i}-${m.at || Date.now()}-${m.role}`,
      type: m.role === 'user' ? 'user' : 'ai',
      content: m.content,
      code: m.code || null,
      timestamp: m.at ? new Date(m.at) : new Date(),
      avatar: null,
      source: m.inputMode || undefined,
    }));
}

export function AIProvider({ children }) {
  const { isAuthenticated, logout: authLogout } = useAuth();
  const voice = useVoice();
  const {
    activeConversationId,
    activeConversation,
    syncAfterChat,
    loadConversation,
    newConversation,
    resetAll: resetConversations,
  } = useConversations();

  const [messages, setMessages] = useState(GREETING());
  const [isThinking, setIsThinking] = useState(false);
  const [hasFailedAttempt, setHasFailedAttempt] = useState(false);
  const [preference, setPreferenceState] = useState(() => {
    try {
      return localStorage.getItem(PREFERENCE_KEY) || 'auto';
    } catch {
      return 'auto';
    }
  });
  const [settings, setSettings] = useState({
    language: 'javascript',
    level: 'beginner',
    teachingMode: 'learn',
  });
  const [activeAction, setActiveAction] = useState(null);
  const [responseMode, setResponseMode] = useState(null);
  const [practiceState, setPracticeState] = useState(null); // { question, feedback, score, evaluation }
  const [openPractice, setOpenPractice] = useState(false); // signal to open CodePractice
  const [practiceMode, setPracticeMode] = useState(null); // 'practice' | 'quiz'

  const isThinkingRef = useRef(false);
  isThinkingRef.current = isThinking;

  const pendingRetryRef = useRef(null);
  const syncingRef = useRef(false);
  // Queue of summarization ranges waiting for the summarizer to free up.
  // Each entry: { conversationId, start, end } — message indices to summarize.
  // Purely bookkeeping: never affects rendering or chat flow.
  const pendingSummaryRef = useRef([]);
  // True while a flush is in flight, to avoid duplicate requests.
  const flushingRef = useRef(false);
  // True once the user has sent a message this session. Prevents the
  // "no active conversation" effect below from wiping optimistic user
  // messages and error bubbles while no server conversation exists yet.
  const interactedRef = useRef(false);

  const setPreference = useCallback((pref) => {
    setPreferenceState(pref);
    try {
      localStorage.setItem(PREFERENCE_KEY, pref);
    } catch {
      /* noop */
    }
  }, []);

  // Reset all AI state on logout.
  useEffect(() => {
    if (isAuthenticated) return;
    voice.stopSpeaking();
    setIsThinking(false);
    setHasFailedAttempt(false);
    setActiveAction(null);
    setResponseMode(null);
    pendingRetryRef.current = null;
    syncingRef.current = false;
    interactedRef.current = false;
    setSettings({ language: 'javascript', level: 'beginner', teachingMode: 'learn' });
    setMessages(GREETING());
  }, [isAuthenticated, voice]);

  // When ConversationContext loads a conversation, populate AI messages.
  // Deliberately keyed only on activeConversation: re-running this when
  // isThinking toggles would overwrite the optimistic user message and the AI
  // reply with the stale saved snapshot while chatting in a loaded history
  // conversation.
  useEffect(() => {
    if (!activeConversation) {
      // No active conversation — show greeting (but only if we're not in the middle of something).
      // Also skip if we just synced after a chat (syncingRef prevents race condition),
      // and skip if the user already sent messages this session (interactedRef prevents
      // wiping optimistic/error messages before any server conversation exists).
      if (!isThinkingRef.current && !syncingRef.current && !interactedRef.current) {
        setMessages(GREETING());
      }
      return;
    }

    const serverMessages = activeConversation.messages || [];
    interactedRef.current = false;
    setSettings((s) => ({
      ...s,
      language: activeConversation.language || s.language,
      level: activeConversation.level || s.level,
      teachingMode: activeConversation.teachingMode || s.teachingMode,
    }));

    if (serverMessages.length === 0) {
      setMessages(GREETING());
      return;
    }
    setMessages([
      ...GREETING(),
      ...serverMessagesToFrontend(serverMessages),
    ]);
  }, [activeConversation]);

  /**
   * Flush the browser-side summarization queue.
   * If the backend reported its summarizer was busy, the queued ranges are
   * sent for summarization now that the summarizer may be free. Declared
   * BEFORE runChat so it can safely appear in runChat's dependency array.
   * Failures are non-fatal — entries stay queued for the next attempt.
   */
  const flushSummaryQueue = useCallback(async () => {
    if (flushingRef.current) return;
    const queue = pendingSummaryRef.current;
    if (!queue.length) return;

    flushingRef.current = true;
    try {
      // Process entries in order; stop if summarizer is still busy.
      const remaining = [];
      for (let i = 0; i < queue.length; i++) {
        const entry = queue[i];
        try {
          const { data } = await api.get(
            `/ai/conversations/${entry.conversationId}/summarizer-status`,
          );
          if (data.status === 'summarizing') {
            // Still busy — keep this and all subsequent entries in queue.
            remaining.push(...queue.slice(i));
            break;
          }
          // Summarizer is free — send this entry for summarization.
          await api.post(
            `/ai/conversations/${entry.conversationId}/summarize-pending`,
            { start: entry.start, end: entry.end },
          );
        } catch {
          // Non-fatal — keep entry in queue for next attempt.
          remaining.push(entry);
        }
      }
      pendingSummaryRef.current = remaining;
    } finally {
      flushingRef.current = false;
    }
  }, []);

  /** Core request lifecycle. */
  const runChat = useCallback(
    async ({ text, inputMode, overrides = {} }) => {
      setIsThinking(true);
      voice.setThinking();
      try {
        // Reset teachingMode to 'learn' for regular chat (no overrides).
        const mode = overrides.teachingMode || settings.teachingMode;
        const effectiveMode = overrides.teachingMode ? mode : (mode === 'interview' || mode === 'practice' || mode === 'quiz' || mode === 'debug') ? 'learn' : mode;

        const { data } = await api.post('/ai/chat', {
          message: text,
          conversationId: activeConversationId || undefined,
          inputMode,
          language: overrides.language || settings.language,
          level: overrides.level || settings.level,
          teachingMode: effectiveMode,
          codingContext: overrides.codingContext || undefined,
          lessonId: overrides.lessonId || undefined,
          projectId: overrides.projectId || overrides.codingContext?.projectId || undefined,
        });

        const finalMode = applyPreference(data.responseMode, preference);
        setResponseMode(finalMode);
        const isPlaceholder = !data.message || /^\s*\{\s*(message|title|reply|code)?\s*\}\s*$/i.test(String(data.message).trim()) || String(data.message).trim() === '{}';
        const safeContent = isPlaceholder
          ? "I'm here to help! Could you rephrase your question or let me know what you'd like to learn?"
          : (data.message || '');
        const aiMessage = {
          id: uid('ai'),
          type: 'ai',
          content: safeContent,
          code: data.code || null,
          timestamp: new Date(),
          avatar: null,
          modality: finalMode,
        };
        const revealAiMessage = () => {
          setMessages((prev) =>
            prev.some((m) => m.id === aiMessage.id) ? prev : [...prev, aiMessage],
          );
        };
        setIsThinking(false);
        setHasFailedAttempt(false);
        pendingRetryRef.current = null;

        // Sync conversation list and active ID with ConversationContext.
        // Set syncingRef to prevent the activeConversation useEffect from
        // wiping messages during the brief null state of the re-fetch.
        if (data.conversationId) {
          syncingRef.current = true;
          syncAfterChat(data.conversationId);
          // Clear the flag after a short delay to allow the useEffect to run.
          setTimeout(() => { syncingRef.current = false; }, 500);
        }

        // If the summarizer was busy, queue this range on the browser side;
        // it is flushed (best-effort) before the next message is sent.
        if (data.summarizerBusy && data.pendingRange && data.conversationId) {
          pendingSummaryRef.current.push({
            conversationId: data.conversationId,
            start: data.pendingRange.start,
            end: data.pendingRange.end,
          });
        }

        if (finalMode !== 'text' && aiMessage.content && voice.support.tts && voice.voiceEnabled) {
          // Reveal the text only when speech playback begins so text and voice
          // appear together (no period where text is visible before audio).
          voice.speakResponse(aiMessage.content, aiMessage.id, { onStart: revealAiMessage });
        } else {
          revealAiMessage();
          voice.setIdle();
        }
      } catch (error) {
        setIsThinking(false);
        voice.setIdle();
        const content =
          error?.response?.data?.message ||
          "I couldn't process that request right now.\nPlease try again.";
        setMessages((prev) => [
          ...prev,
          {
            id: uid('err'),
            type: 'ai',
            content,
            timestamp: new Date(),
            avatar: null,
            failed: true,
          },
        ]);
        pendingRetryRef.current = { text, inputMode, overrides };
        setHasFailedAttempt(true);
      }
    },
    [activeConversationId, preference, settings, voice, syncAfterChat, flushSummaryQueue],
  );

  const sendMessage = useCallback(
    (rawText, inputMode = 'text', overrides = {}) => {
      const text = (rawText || '').trim();
      if (!text) return;
      if (isThinkingRef.current) return;

      // Best-effort flush of any queued summarization work (non-blocking).
      void flushSummaryQueue();

      voice.stopSpeaking();
      setMessages((prev) => [
        ...prev,
        {
          id: uid('user'),
          type: 'user',
          content: text,
          timestamp: new Date(),
          avatar: null,
          source: inputMode,
        },
      ]);
      interactedRef.current = true;
      pendingRetryRef.current = null;
      runChat({ text, inputMode, overrides });
    },
    [runChat, voice, flushSummaryQueue],
  );

  /** Send a practice message (generate question or evaluate code) without adding to chat. */
  const sendPracticeMessage = useCallback(
    async (message, practiceMode, codingContext = {}) => {
      setIsThinking(true);
      try {
        const { data } = await api.post('/ai/chat', {
          message,
          practiceMode,
          conversationId: activeConversationId || undefined,
          language: settings.language,
          level: settings.level,
          teachingMode: 'practice',
          codingContext,
        });
        setIsThinking(false);
        if (data.practice?.action === 'question') {
          setPracticeState({ type: 'question', question: data.practice.question, feedback: null, score: null });
        } else if (data.practice?.action === 'evaluation') {
          setPracticeState((prev) => ({
            ...prev,
            type: 'evaluation',
            feedback: data.practice.evaluation,
            score: data.practice.evaluation.score,
          }));
        }
        return data;
      } catch (err) {
        setIsThinking(false);
        console.error('Practice message failed:', err);
        return null;
      }
    },
    [activeConversationId, settings],
  );

  const clearPractice = useCallback(() => setPracticeState(null), []);

  const sendRef = useRef(sendMessage);
  sendRef.current = sendMessage;

  useEffect(() => {
    voice.setFinalTranscriptHandler((spokenText) => {
      sendRef.current(spokenText, 'voice');
    });
    return () => voice.setFinalTranscriptHandler(null);
  }, [voice]);

  const retryLast = useCallback(() => {
    const pending = pendingRetryRef.current;
    if (!pending) return;
    pendingRetryRef.current = null;
    setHasFailedAttempt(false);
    setMessages((prev) => prev.filter((m) => !m.failed));
    runChat(pending);
  }, [runChat]);

  // Clear active conversation — start fresh without deleting anything.
  const clearConversation = useCallback(() => {
    voice.stopSpeaking();
    setResponseMode(null);
    setHasFailedAttempt(false);
    setActiveAction(null);
    pendingRetryRef.current = null;
    interactedRef.current = false;
    setSettings({ language: 'javascript', level: 'beginner', teachingMode: 'learn' });
    setMessages(GREETING());
    newConversation();
  }, [voice, newConversation]);

  // Full delete — clears all conversations on server.
  const deleteAllConversations = useCallback(async () => {
    try {
      await api.delete('/ai/conversation');
    } catch {
      /* clear locally regardless */
    }
    voice.stopSpeaking();
    setResponseMode(null);
    setHasFailedAttempt(false);
    setActiveAction(null);
    pendingRetryRef.current = null;
    interactedRef.current = false;
    setSettings({ language: 'javascript', level: 'beginner', teachingMode: 'learn' });
    setMessages(GREETING());
    resetConversations();
  }, [voice, resetConversations]);

  const triggerQuickAction = useCallback(
    (actionId) => {
      const config = QUICK_ACTION_PROMPTS[actionId];
      if (!config) return;
      setActiveAction(actionId);
      setSettings((s) => ({ ...s, teachingMode: config.teachingMode }));
      // Practice and quiz open CodePractice instead of sending a chat message.
      if (actionId === 'practice' || actionId === 'quiz') {
        setPracticeMode(actionId);
        setOpenPractice(true);
        return;
      }
      sendMessage(config.prompt, 'text', { teachingMode: config.teachingMode });
    },
    [sendMessage],
  );

  const clearOpenPractice = useCallback(() => {
    setOpenPractice(false);
    setPracticeMode(null);
    setActiveAction(null);
  }, []);

  // Load a specific conversation from history (called from TextConsole after ConversationContext loads it).
  const loadConversationMessages = useCallback(
    async (id) => {
      const data = await loadConversation(id);
      return data;
    },
    [loadConversation],
  );

  const value = useMemo(
    () => ({
      messages,
      isThinking,
      currentConversationId: activeConversationId,
      hasFailedAttempt,
      responseMode,
      preference,
      setPreference,
      settings,
      setSettings,
      activeAction,
      sendMessage,
      sendPracticeMessage,
      practiceState,
      clearPractice,
      openPractice,
      clearOpenPractice,
      practiceMode,
      retryLast,
      clearConversation,
      deleteAllConversations,
      triggerQuickAction,
      loadConversationMessages,
      flushSummaryQueue,
    }),
    [
      messages,
      isThinking,
      activeConversationId,
      hasFailedAttempt,
      responseMode,
      preference,
      setPreference,
      settings,
      activeAction,
      sendMessage,
      sendPracticeMessage,
      practiceState,
      clearPractice,
      openPractice,
      clearOpenPractice,
      practiceMode,
      retryLast,
      clearConversation,
      deleteAllConversations,
      triggerQuickAction,
      loadConversationMessages,
      flushSummaryQueue,
    ],
  );

  return <AIContext.Provider value={value}>{children}</AIContext.Provider>;
}
