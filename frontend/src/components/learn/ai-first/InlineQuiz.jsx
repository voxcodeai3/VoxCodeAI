import { useState, useEffect, useRef, useCallback } from 'react';
import { Loader2, CheckCircle2, XCircle, ArrowRight, RotateCcw, Mic, MicOff, AlertCircle, X } from 'lucide-react';
import * as quizApi from '../../../services/miniQuizApi';
import { useVoice } from '../../../context/VoiceContext';

export default function InlineQuiz({ quizId, onComplete, onBack }) {
  const [quiz, setQuiz] = useState(null);
  const [loading, setLoading] = useState(true);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [answers, setAnswers] = useState({});
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState(null);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [hint, setHint] = useState(null);
  const [hintLoading, setHintLoading] = useState(false);
  const voice = useVoice();
  const answersRef = useRef(answers);
  answersRef.current = answers;
  const submittingRef = useRef(false);
  const advanceTimerRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    if (!quizId) { setLoading(false); return; }
    setLoading(true);
    setError(null);
    quizApi.getQuiz(quizId)
      .then(r => {
        if (cancelled) return;
        const loaded = r.quiz;
        setQuiz(loaded);
        if (loaded?.status === 'completed') {
          setResult({
            score: loaded.score,
            total: loaded.total,
            percentage: loaded.percentage,
            passed: loaded.passed,
            nextTopic: null,
          });
        } else {
          const map = {};
          (loaded?.answers || []).forEach((a) => { map[a.questionId] = a.answer; });
          setAnswers(map);
          const qs = loaded?.questions || [];
          const firstUnanswered = qs.findIndex((qq) => !map[qq.id]);
          setCurrentIdx(firstUnanswered === -1 ? Math.max(0, qs.length - 1) : firstUnanswered);
        }
        setLoading(false);
      })
      .catch(() => { if (!cancelled) setLoading(false); });
    return () => { cancelled = true; };
  }, [quizId]);

  useEffect(() => () => {
    if (advanceTimerRef.current) clearTimeout(advanceTimerRef.current);
  }, []);

  // Failed submissions/completions auto-dismiss after 15s (or via the X).
  useEffect(() => {
    if (!error) return;
    const timer = setTimeout(() => setError(null), 15000);
    return () => clearTimeout(timer);
  }, [error]);

  useEffect(() => {
    voice.setFinalTranscriptHandler((spokenText) => {
      if (!spokenText || !quiz) return;
      const questions = quiz.questions || [];
      const q = questions[currentIdx];
      if (!q) return;

      if (q.type === 'multiple_choice' || q.type === 'true_false') {
        const options = q.options || [];
        const lower = spokenText.toLowerCase().trim();
        const matched = options.find(opt => opt.toLowerCase().trim() === lower)
          || options.find(opt => opt.toLowerCase().includes(lower))
          || options.find(opt => lower.includes(opt.toLowerCase().trim()));
        if (matched) {
          setAnswers(prev => ({ ...prev, [q.id]: matched }));
          setFeedback(null);
          setHint(null);
          setError(null);
        }
      } else {
        setAnswers(prev => ({ ...prev, [q.id]: spokenText }));
        setFeedback(null);
        setHint(null);
        setError(null);
      }
    });
    return () => voice.setFinalTranscriptHandler(null);
  }, [voice, quiz, currentIdx]);

  const handleVoiceToggle = useCallback(() => {
    if (voice.isListening) {
      voice.stopListening();
    } else {
      if (voice.isSpeaking) voice.stopSpeaking();
      voice.startListening();
    }
  }, [voice]);

  const handleCompleteQuiz = useCallback(async () => {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    try {
      const comp = await quizApi.completeQuiz(quizId);
      if (comp?.quiz) setQuiz(comp.quiz);
      setResult(comp?.result || {
        score: comp?.quiz?.score,
        total: comp?.quiz?.total,
        percentage: comp?.quiz?.percentage,
        passed: comp?.quiz?.passed,
        nextTopic: null,
      });
    } catch (err) {
      setError({ message: err?.response?.data?.message || 'Could not complete the quiz. Please try again.' });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }, [quizId]);

  if (!quizId) return <div className="text-sm text-white/40 p-4">No quiz available.</div>;
  if (loading) return <div className="flex items-center justify-center py-8"><Loader2 className="w-5 h-5 text-white/40 animate-spin" /></div>;
  if (!quiz) return <div className="text-sm text-white/40 p-4">Quiz not found.</div>;
  if (result) return <QuizResult result={result} quiz={quiz} onComplete={onComplete} onBack={onBack} />;

  const questions = quiz.questions || [];
  const q = questions[currentIdx];
  if (!q) return <div className="text-sm text-white/40 p-4">No questions in this quiz.</div>;
  const total = questions.length;
  const progress = ((currentIdx + 1) / total) * 100;
  const hasFeedback = Boolean(feedback && feedback.status !== 'error');
  const isLast = currentIdx === total - 1;

  const handleAnswer = (answer) => {
    setAnswers(prev => ({ ...prev, [q.id]: answer }));
    setFeedback(null);
    setHint(null);
    setError(null);
  };

  const handleSubmit = async () => {
    if (!q || submittingRef.current) return;
    // Last question already submitted (e.g. completion failed earlier):
    // retry completion without re-submitting the answer.
    if (isLast && hasFeedback) {
      await handleCompleteQuiz();
      return;
    }
    if (hasFeedback) return; // waiting for auto-advance

    const answer = answers[q.id];
    if (!answer || !String(answer).trim()) return;

    submittingRef.current = true;
    setSubmitting(true);
    setError(null);
    let submitted = false;
    try {
      const r = await quizApi.submitAnswer(quizId, q.id, answer);
      setFeedback(r.evaluation || { status: 'incorrect', explanation: 'Answer submitted.' });
      if (r.quiz) setQuiz(prev => ({ ...(prev || {}), answers: r.quiz.answers }));
      submitted = true;
      if (!isLast) {
        advanceTimerRef.current = setTimeout(() => {
          advanceTimerRef.current = null;
          setCurrentIdx(prev => prev + 1);
          setFeedback(null);
          setHint(null);
          setError(null);
        }, 1500);
      }
    } catch (err) {
      setError({ message: err?.response?.data?.message || 'Failed to submit. Please try again.' });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }

    if (submitted && isLast) {
      await handleCompleteQuiz();
    }
  };

  const handleHint = async () => {
    if (hintLoading) return;
    setHintLoading(true);
    try {
      const r = await quizApi.getHint(quizId, q.id);
      setHint(r.hint);
    } catch {}
    setHintLoading(false);
  };

  return (
    <div className="max-w-lg mx-auto p-3 sm:p-4">
      <div className="flex items-center justify-between mb-4">
        <span className="text-xs text-white/40">Question {currentIdx + 1} of {total}</span>
        <button onClick={onBack} className="text-xs text-cyan-300 hover:text-cyan-200 min-w-[32px] min-h-[32px] flex items-center justify-center">← Back to chats</button>
      </div>
      <div className="h-1 rounded-full bg-white/[0.06] overflow-hidden mb-4 sm:mb-5">
        <div className="h-full rounded-full bg-cyan-400/60 transition-all" style={{ width: `${progress}%` }} />
      </div>

      {q.code && (
        <pre className="bg-white/[0.04] border border-white/[0.06] rounded-lg p-3 text-xs text-white/70 font-mono mb-4 overflow-x-auto">{q.code}</pre>
      )}

      <div className="text-sm text-white/80 mb-4 leading-relaxed">{q.question}</div>

      {q.type === 'multiple_choice' || q.type === 'true_false' ? (
        <div className="space-y-2 mb-4">
          {(q.options || []).map((opt, i) => (
            <button
              key={i}
              onClick={() => handleAnswer(opt)}
              disabled={hasFeedback}
              className={`w-full text-left px-3 py-3 rounded-lg border text-sm transition-colors min-h-[44px] ${
                answers[q.id] === opt
                  ? 'bg-cyan-500/15 border-cyan-400/30 text-white'
                  : 'bg-white/[0.02] border-white/[0.06] text-white/60 hover:bg-white/[0.04]'
              } disabled:opacity-70`}
            >
              {opt}
            </button>
          ))}
        </div>
      ) : (
        <textarea
          value={answers[q.id] || ''}
          onChange={e => handleAnswer(e.target.value)}
          disabled={hasFeedback}
          placeholder="Type your answer..."
          className="w-full bg-white/[0.04] border border-white/[0.08] rounded-lg px-3 py-2 text-sm text-white placeholder-white/30 focus:outline-none focus:border-white/15 mb-4 resize-none disabled:opacity-70"
          rows={3}
        />
      )}

      {voice.errorMessage && (
        <div className="mb-2 px-2 py-1.5 rounded bg-amber-400/10 border border-amber-400/20 flex items-center gap-2">
          <AlertCircle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
          <span className="text-[11px] text-amber-300">{voice.errorMessage}</span>
        </div>
      )}

      {voice.isListening && (
        <div className="mb-3 px-2 py-1.5 rounded bg-cyan-500/10 border border-cyan-400/20 flex items-center gap-2">
          <div className="w-2 h-2 rounded-full bg-cyan-400 animate-pulse" />
          <span className="text-xs text-cyan-300">{voice.transcript || 'Listening...'}</span>
        </div>
      )}

      {hint && (
        <div className="mb-3 p-3 rounded-lg bg-amber-400/10 border border-amber-400/20 text-xs text-amber-300">{hint}</div>
      )}

      {feedback && feedback.status !== 'error' && (
        <div className={`mb-3 p-3 rounded-lg text-xs ${
          feedback.status === 'correct'
            ? 'bg-emerald-400/10 border border-emerald-400/20 text-emerald-300'
            : feedback.status === 'partial'
              ? 'bg-amber-400/10 border border-amber-400/20 text-amber-300'
              : 'bg-rose-400/10 border border-rose-400/20 text-rose-300'
        }`}>
          {feedback.explanation}
        </div>
      )}

      {error && (
        <div className="mb-3 p-3 rounded-lg bg-rose-400/10 border border-rose-400/20 text-xs text-rose-300 flex items-center justify-between gap-2">
          <span>{error.message}</span>
          <div className="flex items-center gap-1.5 shrink-0">
            {isLast && hasFeedback && (
              <button
                onClick={handleCompleteQuiz}
                disabled={submitting}
                className="px-2 py-1 rounded border border-rose-400/30 hover:bg-rose-400/10 disabled:opacity-40"
              >
                Retry
              </button>
            )}
            <button
              onClick={onBack}
              className="px-2 py-1 rounded border border-white/15 text-white/70 hover:bg-white/[0.06]"
            >
              Back to chats
            </button>
            <button
              type="button"
              onClick={() => setError(null)}
              aria-label="Dismiss error"
              title="Dismiss"
              className="p-1 rounded text-rose-300/70 hover:text-rose-100 hover:bg-rose-400/15 transition-colors"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      <div className="flex gap-2">
        {voice.support.speech && (
          <button
            onClick={handleVoiceToggle}
            className={`px-3 py-2.5 rounded-lg border text-xs flex items-center gap-1.5 min-h-[44px] ${
              voice.isListening
                ? 'border-rose-400/30 bg-rose-400/10 text-rose-400 animate-pulse'
                : 'border-white/[0.08] text-white/50 hover:text-white/70'
            }`}
          >
            {voice.isListening ? <MicOff className="w-3.5 h-3.5" /> : <Mic className="w-3.5 h-3.5" />}
            {voice.isListening ? 'Stop' : 'Voice'}
          </button>
        )}
        <button
          onClick={handleHint}
          disabled={hintLoading || hasFeedback}
          className="px-3 py-2.5 rounded-lg border border-white/[0.08] text-xs text-white/50 hover:text-white/70 disabled:opacity-30 min-h-[44px]"
        >
          {hintLoading ? '...' : 'Hint'}
        </button>
        <button
          onClick={handleSubmit}
          disabled={submitting || (hasFeedback && !isLast) || !answers[q.id] || !String(answers[q.id]).trim()}
          className="flex-1 px-3 py-2.5 rounded-lg bg-cyan-500/15 text-cyan-400 text-sm font-medium hover:bg-cyan-500/25 disabled:opacity-30 disabled:cursor-not-allowed flex items-center justify-center gap-2 min-h-[44px]"
        >
          {submitting ? <Loader2 className="w-4 h-4 animate-spin" /> : isLast ? 'Complete' : 'Submit'}
        </button>
      </div>
      <button
        onClick={onBack}
        className="mt-2 w-full py-2 rounded-lg border border-white/[0.06] text-xs text-white/50 hover:text-white/80 hover:bg-white/[0.03]"
      >
        ← Back to chats
      </button>
    </div>
  );
}

function QuizResult({ result, quiz, onComplete, onBack }) {
  const pct = result.percentage || 0;
  const passed = result.passed;
  const label = pct >= 80 ? 'Strong understanding' : pct >= 60 ? 'Good progress — a few areas to review' : 'Let\'s review this topic';

  return (
    <div className="max-w-lg mx-auto p-6 text-center">
      <div className={`w-16 h-16 rounded-full mx-auto mb-4 flex items-center justify-center ${
        passed ? 'bg-emerald-400/15' : 'bg-amber-400/15'
      }`}>
        {passed
          ? <CheckCircle2 className="w-8 h-8 text-emerald-400" />
          : <XCircle className="w-8 h-8 text-amber-400" />}
      </div>
      <div className="text-3xl font-bold text-white mb-1">{result.score}/{result.total}</div>
      <div className="text-sm text-white/50 mb-1">{pct}%</div>
      <div className={`text-sm mb-6 ${passed ? 'text-emerald-400' : 'text-amber-400'}`}>{label}</div>

      <div className="flex gap-3 justify-center">
        {!passed && (
          <button
            onClick={onBack}
            className="px-4 py-2 rounded-lg border border-white/[0.08] text-sm text-white/60 hover:text-white/80 flex items-center gap-2"
          >
            <RotateCcw className="w-4 h-4" /> Review Topic
          </button>
        )}
        <button
          onClick={() => onComplete?.(result)}
          className="px-4 py-2 rounded-lg bg-cyan-500/15 text-cyan-400 text-sm font-medium hover:bg-cyan-500/25 flex items-center gap-2"
        >
          {passed ? 'Continue Learning' : 'Try Again'} <ArrowRight className="w-4 h-4" />
        </button>
      </div>
      <button
        onClick={onBack}
        className="mt-4 text-xs text-white/40 hover:text-white/70"
      >
        ← Back to chats
      </button>
    </div>
  );
}
