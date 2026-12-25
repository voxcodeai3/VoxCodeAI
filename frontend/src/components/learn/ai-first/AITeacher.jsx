import { useState, useEffect, useRef, useCallback } from 'react';
import { Send, Loader2, Volume2, VolumeX, Mic, MicOff, AlertCircle, ArrowRight, X } from 'lucide-react';
import api from '../../../services/api';
import { useVoice } from '../../../context/VoiceContext';
import Markdown from '../../Markdown';

/**
 * Extract a clean, human-readable message from an AI response.
 * The backend may occasionally return raw JSON in various formats (legacy prompts,
 * new prompts, or malformed responses). We parse it and pull out the readable
 * text so raw JSON objects are never dumped into the chat.
 */
function extractAiMessage(raw) {
  if (!raw) return '';
  let content = String(raw).trim();

  // If it looks like JSON, try to extract the message from known fields
  if (content.startsWith('{') || content.startsWith('[')) {
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === 'object') {
        // Try known message fields in priority order
        const messageFields = [
          'message',      // New format from teachNextTopic
          'reply',        // Standard generateResponse format
          'content',      // Alternative field
          'text',         // Alternative field
          'answer',       // Alternative field
          'response',     // Alternative field
          'output',       // Alternative field
        ];

        for (const field of messageFields) {
          if (parsed[field] && typeof parsed[field] === 'string' && parsed[field].trim()) {
            content = parsed[field].trim();
            break;
          }
        }

        // If no known field found, try to stringify the whole object
        if (content.startsWith('{') || content.startsWith('[')) {
          // Last resort: if it's an object with a single string value, use that
          const values = Object.values(parsed);
          const firstString = values.find(v => typeof v === 'string' && v.trim());
          if (firstString) {
            content = firstString.trim();
          }
        }
      }
    } catch {
      // Not valid JSON — keep the original string.
    }
  }

  return content.trim();
}

export default function AITeacher({ sessionId, session, onStateChange, onMessage }) {
  const [messages, setMessages] = useState([]);
  const [input, setInput] = useState('');
  const [sending, setSending] = useState(false);
  const messagesEndRef = useRef(null);
  const inputRef = useRef(null);
  const voice = useVoice();
  const sendingRef = useRef(false);
  sendingRef.current = sending;
  // Message ids already read aloud. The auto-speak effect below must fire
  // at most once per message — without this, every VoiceProvider re-render
  // (including the speaking→idle transition when speech ENDS) re-triggers
  // the effect and the same message repeats forever.
  const spokenRef = useRef(new Set());
  // Guards the one-time auto-start of teaching for a freshly created session.
  const autoStartedRef = useRef(null);
  // Tracks which session the current messages belong to so switching sessions
  // (e.g. another learning path) never leaks the previous conversation.
  const loadedSessionRef = useRef(null);
  // 15s auto-dismiss timers for failed/error chat bubbles.
  const errorTimersRef = useRef(new Map());

  const dismissMessage = useCallback((id) => {
    const timer = errorTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      errorTimersRef.current.delete(id);
    }
    setMessages(prev => prev.filter(m => m.id !== id));
  }, []);

  // Failed messages are temporary: each error bubble disappears on its own
  // after 15s unless the user dismisses it first.
  useEffect(() => {
    const timers = errorTimersRef.current;
    const currentErrorIds = new Set(messages.filter(m => m.isError).map(m => m.id));
    for (const id of currentErrorIds) {
      if (!timers.has(id)) {
        timers.set(id, setTimeout(() => {
          timers.delete(id);
          setMessages(prev => prev.filter(m => m.id !== id));
        }, 15000));
      }
    }
    for (const [id, timer] of timers.entries()) {
      if (!currentErrorIds.has(id)) {
        clearTimeout(timer);
        timers.delete(id);
      }
    }
  }, [messages]);

  useEffect(() => () => {
    for (const timer of errorTimersRef.current.values()) clearTimeout(timer);
    errorTimersRef.current.clear();
  }, []);

  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  useEffect(scrollToBottom, [messages, scrollToBottom]);

  // "Next" handler: asks the AI to teach the current topic + 3 check
  // questions. Also used to auto-start the first topic on a fresh session.
  const handleNext = useCallback(async () => {
    if (!sessionId || sendingRef.current) return;
    const previousState = session?.teachingState || 'teaching';
    setSending(true);
    // Clicking Next starts a fresh lesson: move the progress bar back to
    // Teaching immediately instead of leaving it stuck on Quiz while the AI
    // generates the new lesson. Restored if the request fails.
    onStateChange?.('teaching', session);
    try {
      const { data } = await api.post(`/learning/teaching/session/${sessionId}/next`);
      setMessages(prev => [...prev, {
        id: `ai-${Date.now()}`,
        role: 'assistant',
        content: extractAiMessage(data.message),
        timestamp: new Date(),
      }]);
      onStateChange?.(data.state, data.session);
    } catch (err) {
      onStateChange?.(previousState, session);
      const errMsg = err?.response?.data?.message || 'Could not start the lesson. Please try again.';
      setMessages(prev => [...prev, {
        id: `err-${Date.now()}`,
        role: 'assistant',
        content: errMsg,
        isError: true,
      }]);
    } finally {
      setSending(false);
    }
  }, [sessionId, session, onStateChange]);

  // Stable ref so the history effect can trigger auto-start without re-running.
  const handleNextRef = useRef(handleNext);
  handleNextRef.current = handleNext;

  // Load conversation history when the teaching session's linked Conversation
  // becomes available, and show a welcome message only when there is no prior
  // history to resume from. Depends on conversationId (not the whole session
  // object) so state updates during a lesson don't re-trigger the fetch.
  const conversationId = session?.conversationId || null;
  useEffect(() => {
    let cancelled = false;
    async function init() {
      if (!sessionId) {
        loadedSessionRef.current = null;
        setMessages([]);
        return;
      }

      // Session changed (e.g. another learning path): wipe the previous
      // path's messages and auto-speak bookkeeping before loading this
      // session's own dedicated-history conversation.
      if (loadedSessionRef.current !== sessionId) {
        loadedSessionRef.current = sessionId;
        spokenRef.current = new Set();
        autoStartedRef.current = null;
        setMessages([]);
      }

      if (!session) return;

      // Try to load previous conversation history first. The api client's
      // baseURL already includes /api, so the path must not repeat it.
      if (conversationId) {
        try {
          const { data } = await api.get(`/conversations/${conversationId}`);
          if (cancelled) return;
          const serverMessages = data.messages || [];
          if (serverMessages.length > 0) {
            const loaded = serverMessages.map((m, i) => ({
              id: `h-${i}-${m.at}-${m.role}`,
              role: m.role,
              content: m.content,
              code: m.code || null,
              timestamp: m.at ? new Date(m.at) : new Date(),
              source: m.inputMode,
            }));
            // Resumed history must NOT be spoken aloud — mark it as read so
            // the auto-speak effect only speaks genuinely new messages.
            loaded.forEach((m) => spokenRef.current.add(m.id));
            setMessages(loaded);
            // A brand-new session (e.g. the next topic started after a quiz)
            // shares the path's conversation history, so the history is not
            // empty. Still auto-start its lesson when nothing has been taught
            // for this session yet (interactionCount 0).
            const isFreshTopicSession =
              (session.interactionCount || 0) === 0 &&
              (session.teachingState || 'teaching') === 'teaching' &&
              !(session.pendingQuestions?.length);
            if (isFreshTopicSession && autoStartedRef.current !== sessionId) {
              autoStartedRef.current = sessionId;
              handleNextRef.current();
            }
            return; // history loaded — do not show welcome
          }
        } catch (err) {
          if (!cancelled) {
            console.error('Failed to load teaching history:', err.message);
          }
        }
      }

      // No history — this is a fresh session. Auto-start teaching the first
      // topic so the AI begins without the user having to send anything.
      if (!cancelled && autoStartedRef.current !== sessionId) {
        autoStartedRef.current = sessionId;
        handleNextRef.current();
      }
    }
    init();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [conversationId, sessionId]);

  const { voiceEnabled, speakResponse } = voice;

  useEffect(() => {
    if (messages.length === 0) return;
    const last = messages[messages.length - 1];
    if (last.role === 'assistant' && last.id !== 'welcome' && !last.isError && !spokenRef.current.has(last.id)) {
      // Mark the message as handled even while muted so unmuting later does
      // not unexpectedly replay an older response. Only new replies speak.
      spokenRef.current.add(last.id);
      if (voiceEnabled) speakResponse(last.content, last.id);
    }
  }, [messages, speakResponse, voiceEnabled]);

  const sendMessage = useCallback(async (text) => {
    const msg = (text || '').trim();
    if (!msg || sendingRef.current || !sessionId) return;

    setInput('');
    setSending(true);

    const userMsg = { id: `u-${Date.now()}`, role: 'user', content: msg };
    setMessages(prev => [...prev, userMsg]);

    try {
      const { data } = await api.post(`/learning/teaching/session/${sessionId}/message`, { message: msg });
      const aiMsg = {
        id: `ai-${Date.now()}`,
        role: 'assistant',
        content: extractAiMessage(data.message),
        evaluations: Array.isArray(data.evaluations) && data.evaluations.length
          ? data.evaluations
          : null,
        timestamp: new Date(),
      };
      setMessages(prev => [...prev, aiMsg]);
      onStateChange?.(data.state, data.session);
      onMessage?.(data);
    } catch (err) {
      const errMsg = err?.response?.data?.message || 'Something went wrong. Please try again.';
      setMessages(prev => [...prev, {
        id: `err-${Date.now()}`,
        role: 'assistant',
        content: errMsg,
        isError: true,
      }]);
    } finally {
      setSending(false);
      inputRef.current?.focus();
    }
  }, [sessionId, onStateChange, onMessage]);

  const handleKeyDown = (e) => {
    // Enter sends the message; Shift+Enter inserts a newline in the textarea.
    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.nativeEvent?.isComposing) return;
      e.preventDefault();
      sendMessage(input);
    }
  };

  // Auto-grow the multi-line composer up to a sensible max height, then
  // scroll inside it. Reset when the input is cleared after sending.
  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight || 0, 120)}px`;
  }, [input]);

  const handleVoiceToggle = useCallback(() => {
    if (voice.isListening) {
      voice.stopListening();
    } else {
      if (voice.isSpeaking) {
        voice.stopSpeaking();
      }
      voice.startListening();
    }
  }, [voice]);

  useEffect(() => {
    voice.setFinalTranscriptHandler((spokenText) => {
      if (spokenText && !sendingRef.current) {
        sendMessage(spokenText);
      }
    });
    return () => voice.setFinalTranscriptHandler(null);
  }, [voice, sendMessage]);

  const voiceStateLabel = voice.isListening ? 'Listening...' : voice.isSpeaking ? 'Speaking...' : null;

  return (
    <div className="flex flex-col h-full">
      <div className="flex-1 overflow-y-auto px-3 py-3 space-y-3 min-h-0 sm:px-4">
        {messages.map(msg => (
          <div key={msg.id} className={`flex ${msg.role === 'user' ? 'justify-end' : 'justify-start'}`}>
            <div className={`max-w-[90%] rounded-lg px-3 py-2 text-sm leading-relaxed sm:max-w-[85%] ${
              msg.role === 'user'
                ? 'bg-cyan-500/15 text-white/90 border border-cyan-400/20'
                : msg.isError
                  ? 'bg-rose-500/10 text-rose-300 border border-rose-400/20'
                  : 'bg-white/[0.04] text-white/80 border border-white/[0.06]'
            }`}>
              {msg.isError ? (
                <div className="flex items-start gap-2">
                  <div className="whitespace-pre-wrap text-sm flex-1">{msg.content}</div>
                  <button
                    type="button"
                    onClick={() => dismissMessage(msg.id)}
                    aria-label="Dismiss error"
                    title="Dismiss"
                    className="shrink-0 -mr-1 -mt-1 p-1 rounded text-rose-300/70 hover:text-rose-100 hover:bg-rose-400/15 transition-colors"
                  >
                    <X className="w-3.5 h-3.5" />
                  </button>
                </div>
              ) : msg.role === 'assistant' ? (
                <Markdown content={msg.content} />
              ) : (
                <div className="whitespace-pre-wrap text-sm">{msg.content}</div>
              )}
              {msg.evaluation && (
                <div className={`mt-2 text-xs px-2 py-1 rounded ${
                  msg.evaluation.result === 'correct'
                    ? 'bg-emerald-400/10 text-emerald-400'
                    : msg.evaluation.result === 'partially_correct'
                      ? 'bg-amber-400/10 text-amber-400'
                      : 'bg-rose-400/10 text-rose-400'
                }`}>
                  {msg.evaluation.feedback}
                </div>
              )}
              {Array.isArray(msg.evaluations) && msg.evaluations.length > 0 && (
                <div className="mt-2 space-y-1">
                  {msg.evaluations.map((ev, i) => (
                    <div
                      key={`${ev.id ?? i}-${i}`}
                      className={`text-xs px-2 py-1 rounded ${
                        ev.result === 'correct'
                          ? 'bg-emerald-400/10 text-emerald-300'
                          : ev.result === 'partially_correct'
                            ? 'bg-amber-400/10 text-amber-300'
                            : 'bg-rose-400/10 text-rose-300'
                      }`}
                    >
                      <span className="font-medium">
                        Question {i + 1}: {ev.unanswered ? 'Not answered' : ev.result === 'partially_correct' ? 'Partially correct' : ev.result === 'correct' ? 'Correct' : 'Incorrect'}
                      </span>
                      {ev.feedback ? ` — ${ev.feedback}` : ''}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ))}

        {sending && (
          <div className="flex justify-start">
            <div className="bg-white/[0.04] border border-white/[0.06] rounded-lg px-3 py-2 flex items-center gap-2">
              <Loader2 className="w-3.5 h-3.5 text-cyan-400 animate-spin" />
              <span className="text-xs text-white/40">Thinking...</span>
            </div>
          </div>
        )}

        {voice.isListening && (
          <div className="flex justify-start">
            <div className="bg-cyan-500/10 border border-cyan-400/20 rounded-lg px-3 py-2 flex items-center gap-2">
              <div className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
              <span className="text-xs text-cyan-300">
                {voice.transcript || 'Listening...'}
              </span>
            </div>
          </div>
        )}

        {voice.isSpeaking && (
          <div className="flex justify-start">
            <div className="bg-white/[0.04] border border-white/[0.06] rounded-lg px-3 py-2 flex items-center gap-2">
              <Volume2 className="w-3.5 h-3.5 text-cyan-400 animate-pulse" />
              <span className="text-xs text-white/40">Speaking...</span>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      <div className="border-t border-white/[0.06] px-3 py-2 safe-area-inset-bottom">
        {voice.errorMessage && (
          <div className="mb-2 px-2 py-1.5 rounded bg-amber-400/10 border border-amber-400/20 flex items-center gap-2">
            <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span className="text-[11px] text-amber-300">{voice.errorMessage}</span>
          </div>
        )}

        <div className="flex items-center gap-1.5 sm:gap-2">
          <button
            onClick={voice.toggleVoice}
            className={`p-2 rounded-lg transition-colors min-w-[36px] min-h-[36px] flex items-center justify-center ${
              voice.voiceEnabled ? 'text-cyan-400 bg-cyan-400/10' : 'text-white/30 hover:text-white/50'
            }`}
            title={voice.voiceEnabled ? 'Mute AI voice' : 'Enable AI voice'}
          >
            {voice.voiceEnabled ? <Volume2 className="w-4 h-4" /> : <VolumeX className="w-4 h-4" />}
          </button>

          {voice.support.speech ? (
            <button
              onClick={handleVoiceToggle}
              disabled={sending}
              className={`p-2 rounded-lg transition-colors min-w-[36px] min-h-[36px] flex items-center justify-center ${
                voice.isListening
                  ? 'text-rose-400 bg-rose-400/10 animate-pulse'
                  : voice.isSpeaking
                    ? 'text-amber-400 bg-amber-400/10'
                    : 'text-white/30 hover:text-white/50'
              } disabled:opacity-30`}
              title={voice.isListening ? 'Stop listening' : 'Speak to teacher'}
            >
              {voice.isListening ? <MicOff className="w-4 h-4" /> : <Mic className="w-4 h-4" />}
            </button>
          ) : null}

          <textarea
            ref={inputRef}
            rows={1}
            value={input}
            onChange={e => setInput(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={voice.isListening ? 'Listening...' : 'Answer or ask about this topic... (Shift+Enter for a new line)'}
            className="flex-1 min-w-0 bg-white/[0.04] border border-white/[0.08] rounded-lg px-3 py-2 text-sm text-white placeholder-white/30 focus:outline-none focus:border-white/15 transition-colors resize-none leading-5 max-h-[120px] overflow-y-auto"
            disabled={sending || voice.isListening}
          />

          <button
            onClick={handleNext}
            disabled={sending || voice.isListening}
            className="px-3 rounded-lg bg-cyan-500/15 border border-cyan-400/20 text-cyan-300 hover:bg-cyan-500/25 hover:text-cyan-200 disabled:opacity-30 disabled:cursor-not-allowed transition-colors min-h-[36px] flex items-center gap-1.5 text-sm font-medium shrink-0"
            title="Teach the next topic"
          >
            Next
            <ArrowRight className="w-4 h-4" />
          </button>

          <button
            onClick={() => sendMessage(input)}
            disabled={!input.trim() || sending || voice.isListening}
            className="p-2 rounded-lg bg-cyan-500/15 text-cyan-400 hover:bg-cyan-500/25 disabled:opacity-30 disabled:cursor-not-allowed transition-colors min-w-[36px] min-h-[36px] flex items-center justify-center"
          >
            <Send className="w-4 h-4" />
          </button>
        </div>
      </div>
    </div>
  );
}
