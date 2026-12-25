import { useState, useEffect, useCallback, useRef } from 'react';
import { Loader2, ArrowLeft, ArrowRight, BookOpen, Code2, CheckCircle2, RotateCcw, ChevronLeft, X } from 'lucide-react';
import api from '../../../services/api';
import learningApi from '../../../services/learningApi';
import { getReview, getProgressSummary, getProgressionCheck, markReviewed } from '../../../services/progressApi';
import { storePracticeContext } from '../../../services/practiceApi';
import { startPractice } from '../../../services/practiceApi';
import Roadmap from './Roadmap';
import AITeacher from './AITeacher';
import TeachingProgress from './TeachingProgress';
import InlineQuiz from './InlineQuiz';

export default function LearningExperience({ pathId, onSwitchPath }) {
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [roadmap, setRoadmap] = useState(null);
  const [summary, setSummary] = useState(null);
  const [reviewItems, setReviewItems] = useState([]);
  const [session, setSession] = useState(null);
  const [sessionId, setSessionId] = useState(null);
  const [position, setPosition] = useState(null);
  const [teachingState, setTeachingState] = useState('teaching');
  const [view, setView] = useState('teacher'); // 'teacher' | 'quiz'
  const [quizId, setQuizId] = useState(null);
  const [progression, setProgression] = useState(null);
  const [completing, setCompleting] = useState(false);
  const completingRef = useRef(false);
  const [quizError, setQuizError] = useState(null);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [topicError, setTopicError] = useState(null);

  // Inline failure banners auto-dismiss after 15s (and can be closed by hand).
  useEffect(() => {
    if (!quizError) return;
    const timer = setTimeout(() => setQuizError(null), 15000);
    return () => clearTimeout(timer);
  }, [quizError]);

  useEffect(() => {
    if (!topicError) return;
    const timer = setTimeout(() => setTopicError(null), 15000);
    return () => clearTimeout(timer);
  }, [topicError]);
  // Latest topic the AI is teaching, kept in sync from session summaries so
  // the header / roadmap highlight never lag behind the lesson.
  const [lastTopicInfo, setLastTopicInfo] = useState(null);
  // Ignores responses from an older path load when the path changes mid-fetch.
  const loadSeqRef = useRef(0);

  const loadData = useCallback(async () => {
    if (!pathId) return;
    const seq = ++loadSeqRef.current;
    const isCurrent = () => seq === loadSeqRef.current;
    setLoading(true);
    setError(null);
    // Never keep a previous path's session/conversation on screen while the
    // selected path's own session and chat history are being resolved.
    setSession(null);
    setSessionId(null);
    setPosition(null);
    setLastTopicInfo(null);
    setTeachingState('teaching');
    try {
      const [roadmapRes, summaryRes, reviewRes, currentRes] = await Promise.all([
        api.get(`/learning/paths/${pathId}/roadmap`),
        getProgressSummary(pathId).catch(() => null),
        getReview(pathId).catch(() => []),
        // Scope the active-session lookup to THIS path so switching paths
        // resumes this path's own dedicated conversation instead of the last
        // path session/conversation.
        api.get('/learning/teaching/session/current', { params: { pathId } }),
      ]);
      if (!isCurrent()) return;

      setRoadmap(roadmapRes.data);
      setSummary(summaryRes);
      setReviewItems(reviewRes || []);

      const activeSession = currentRes.data?.session;
      const activePathId =
        activeSession?.learningPath?._id || activeSession?.learningPath;
      const sessionMatchesPath =
        Boolean(activeSession) &&
        (!activePathId || String(activePathId) === String(pathId));

      if (currentRes.data?.hasActive && sessionMatchesPath) {
        setSession(activeSession);
        setSessionId(activeSession._id);
        setPosition(currentRes.data.position);
        setTeachingState(activeSession.teachingState || 'teaching');
        if (activeSession.currentTopicHeading) {
          setLastTopicInfo({
            id: activeSession.currentTopicId,
            title: activeSession.currentTopicHeading,
          });
        }
      } else {
        // No active session for this path — resolve the saved position (the
        // position endpoint falls back to the student's stored currentTopic)
        // and start one there, or at the first roadmap topic.
        const posRes = await api.get(`/learning/paths/${pathId}/position`).catch(() => null);
        if (!isCurrent()) return;
        const firstTopic = roadmapRes.data.stages?.find(s => s.topics?.length)?.topics?.[0];
        const topicId = posRes?.data?.current?.id || firstTopic?.id;
        if (topicId) {
          const sessRes = await api.post('/learning/teaching/session/start', {
            learningPathId: pathId,
            topicId,
          });
          if (!isCurrent()) return;
          setSession(sessRes.data.session);
          setSessionId(sessRes.data.session._id);
          setPosition(sessRes.data.position || posRes?.data || null);
          setTeachingState(sessRes.data.session.teachingState || 'teaching');
        }
      }
    } catch (err) {
      if (isCurrent()) {
        setError('Failed to load learning data. Please try again.');
      }
    }
    if (isCurrent()) setLoading(false);
  }, [pathId]);

  useEffect(() => { loadData(); }, [loadData]);

  const handleStateChange = useCallback((newState, sess) => {
    setTeachingState(newState);
    if (sess) {
      setSession(prev => {
        if (!prev) return prev;
        const next = {
          ...prev,
          teachingState: newState,
          interactionCount: sess.interactionCount ?? prev.interactionCount,
          checksPassed: sess.checksPassed ?? prev.checksPassed,
          // Backend links (or creates) the history Conversation lazily on the
          // first message — keep it in sync so history resume works on reload.
          conversationId: sess.conversationId || prev.conversationId,
        };
        // Session summaries carry the authoritative current topic index. Move
        // the local plan forward so the roadmap/sidebar immediately mark the
        // previous topic completed and the new one current after "Next".
        const idx = typeof sess.currentTopicIndex === 'number' ? sess.currentTopicIndex : null;
        if (idx !== null && Array.isArray(prev.plan?.topics)) {
          next.plan = {
            ...prev.plan,
            currentTopicIndex: idx,
            topics: prev.plan.topics.map((t, i) => ({
              ...t,
              status: i < idx ? 'completed' : i === idx ? 'current' : 'pending',
            })),
          };
        }
        return next;
      });
      // Keep the header / roadmap highlight aligned with the taught topic.
      if (sess.currentTopicHeading) {
        setLastTopicInfo({ id: sess.currentTopicId, title: sess.currentTopicHeading });
        if (sess.currentTopicId) {
          setPosition(prev => prev ? {
            ...prev,
            current: { ...(prev.current || {}), id: sess.currentTopicId, title: sess.currentTopicHeading },
          } : prev);
        }
      }
    }
  }, []);

  const handleStartQuiz = useCallback(async () => {
    if (!sessionId) return;
    setQuizError(null);
    try {
      const r = await api.post('/learning/quiz/start', {
        teachingSessionId: sessionId,
        learningPathId: pathId,
      });
      setQuizId(r.data.quiz._id);
      setView('quiz');
    } catch (err) {
      const msg = err?.response?.data?.message || 'Could not start the quiz. Please try again.';
      console.error('Start quiz failed:', msg);
      setQuizError({ message: msg });
    }
  }, [sessionId, pathId]);

  const handleCompleteTopic = useCallback(async () => {
    if (!sessionId || completingRef.current) return false;
    completingRef.current = true;
    setCompleting(true);
    try {
      const r = await api.post(`/learning/teaching/session/${sessionId}/complete-topic`);
      if (r.data.next?.next) {
        const nextSess = await api.post('/learning/teaching/session/start', {
          learningPathId: pathId,
          topicId: r.data.next.next.id,
        });
        setSession(nextSess.data.session);
        setSessionId(nextSess.data.session._id);
        setPosition(nextSess.data.position || null);
        setTeachingState('teaching');
        setView('teacher');
      }
      return true;
    } catch (err) {
      console.error('Complete topic failed:', err?.response?.data?.message || err.message);
      return false;
    } finally {
      completingRef.current = false;
      setCompleting(false);
    }
  }, [sessionId, pathId]);

  const handleQuizComplete = useCallback(async (result) => {
    setView('teacher');
    setQuizId(null);
    setQuizError(null);
    setProgression(null);
    if (result?.passed && position?.current?.id) {
      const chk = await getProgressionCheck(pathId, position.current.id).catch(() => null);
      setProgression(chk);
      if (chk?.decision === 'READY') {
        await handleCompleteTopic();
      }
    }
    await loadData();
  }, [pathId, position, handleCompleteTopic, loadData]);

  const handlePractice = useCallback(async () => {
    if (!position?.current?.id) return;
    try {
      const r = await startPractice({ pathId, topicId: position.current.id });
      storePracticeContext(r.data.exercise, { pathId, topicId: position.current.id, sessionId });
      window.location.href = '/voxcode?openCode=1';
    } catch (err) { console.error('Start practice failed:', err?.response?.data?.message || err.message); }
  }, [pathId, position, sessionId]);

  const handleNextTopic = useCallback(async () => {
    if (!sessionId) return;
    try {
      const r = await api.post(`/learning/teaching/session/${sessionId}/next-topic`);
      if (r.data.path_completed) {
        loadData();
        return;
      }
      if (r.data.session) {
        setSession(r.data.session);
        setSessionId(r.data.session._id);
        setTeachingState('teaching');
        setView('teacher');
      }
      loadData();
    } catch (err) { console.error('Next topic failed:', err?.response?.data?.message || err.message); }
  }, [sessionId, loadData]);

  const handleReviewTopic = useCallback(async (topic) => {
    if (!topic?.id || !pathId) return;
    setTopicError(null);
    try {
      const sessRes = await api.post('/learning/teaching/session/start', {
        learningPathId: pathId,
        topicId: topic.id,
      });
      setSession(sessRes.data.session);
      setSessionId(sessRes.data.session._id);
      setTeachingState('teaching');
      setView('teacher');
      setSidebarOpen(false);
      getProgressionCheck(pathId, topic.id).then(setProgression).catch(() => {});
    } catch (err) {
      console.error('Topic switch failed:', err?.response?.data?.message || err.message);
      setTopicError({ message: err?.response?.data?.message || 'Could not open this topic. Please try again.' });
    }
  }, [pathId]);

  const handleTopicClick = useCallback((topic, stage) => {
    const tid = topic.id || topic._id;
    const currentTid = position?.current?.id;
    if (tid === currentTid) return;
    handleReviewTopic(topic);
  }, [position, handleReviewTopic]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <Loader2 className="w-5 h-5 text-white/40 animate-spin" />
        <span className="ml-2 text-sm text-white/40">Loading your learning path...</span>
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-center py-16">
        <div className="text-sm text-white/50 mb-3">{error}</div>
        <button onClick={loadData} className="text-sm text-cyan-400 hover:underline">Try again</button>
      </div>
    );
  }

  // Prefer the topic the AI is actually teaching (synced via session summary)
  // so the header never lags behind the lesson; fall back to roadmap position.
  const currentTopic = lastTopicInfo?.title
    ? { id: lastTopicInfo.id, title: lastTopicInfo.title }
    : position?.current;
  const pathTitle = roadmap?.path?.title || 'Learning Path';
  const completedIds = new Set(
    (summary?.completedTopics || []).map(t => typeof t === 'string' ? t : t?._id).filter(Boolean),
  );
  // The active session plan is authoritative for topics already passed via
  // "Next" — include them even if LearningMemory has not caught up yet, so a
  // finished topic never shows as "Needs Review"/unfinished in the sidebar.
  const planTopics = Array.isArray(session?.plan?.topics) ? session.plan.topics : [];
  const planCurrentIdx = typeof session?.plan?.currentTopicIndex === 'number' ? session.plan.currentTopicIndex : -1;
  planTopics.forEach((t, i) => {
    const tid = t?.topicId || t?.id;
    if (tid && (t.status === 'completed' || (planCurrentIdx >= 0 && i < planCurrentIdx))) {
      completedIds.add(tid);
    }
  });
  // Entries recorded without a topicId (e.g. weakness names from an assessment
  // run against an empty roadmap) can't be re-taught, and a topic the plan
  // already marks completed should not keep an old amber "Needs Review" flag.
  const reviewList = reviewItems.filter(item => item.topicId && !completedIds.has(item.topicId));
  const reviewIds = new Set(reviewList.map(item => item.topicId));
  // Keep the progress summary honest when the plan is ahead of LearningMemory.
  const roadmapTopics = roadmap?.flatTopics || [];
  const completedInPath = roadmapTopics.length
    ? roadmapTopics.filter(t => completedIds.has(t.id || t._id)).length
    : completedIds.size;
  const totalTopics = summary?.total || roadmapTopics.length || 0;
  const effectiveSummary = summary
    ? {
        ...summary,
        completed: Math.max(summary.completed || 0, completedInPath),
        total: totalTopics || summary.total,
        percent: totalTopics
          ? Math.round((Math.max(summary.completed || 0, completedInPath) / totalTopics) * 100)
          : summary.percent,
      }
    : null;

  return (
    <div className="min-h-[calc(100vh-4rem)]">
      {/* Mobile sidebar toggle */}
      <div className="lg:hidden border-b border-white/[0.06] px-3 py-2 flex items-center gap-2 sm:px-4 sm:gap-3">
        <button onClick={() => setSidebarOpen(!sidebarOpen)} className="text-white/50 hover:text-white/80 p-1 min-w-[32px] min-h-[32px] flex items-center justify-center">
          <BookOpen className="w-4 h-4" />
        </button>
        <div className="text-xs text-white/40 truncate">{pathTitle}</div>
        {currentTopic && (
          <div className="text-xs text-cyan-400/60 ml-auto truncate">→ {currentTopic.title}</div>
        )}
      </div>

      <div className="flex">
        {/* Sidebar — Roadmap */}
        <aside className={`fixed lg:sticky top-0 lg:top-0 left-0 z-30 h-screen w-72 bg-[#0a0c14] border-r border-white/[0.06] overflow-y-auto transition-transform lg:translate-x-0 ${
          sidebarOpen ? 'translate-x-0' : '-translate-x-full'
        }`}>
          <div className="p-4">
            <div className="flex items-center justify-between mb-4">
              <div>
                <div className="text-sm font-semibold text-white/90">{pathTitle}</div>
                {currentTopic && (
                  <div className="text-xs text-white/40 mt-0.5">
                    {position?.stage?.title && <span>{position.stage.title} › </span>}
                    <span className="text-cyan-400/70">{currentTopic.title}</span>
                  </div>
                )}
              </div>
              <button onClick={() => setSidebarOpen(false)} className="lg:hidden text-white/40 hover:text-white/60 p-1 min-w-[32px] min-h-[32px] flex items-center justify-center">
                <ChevronLeft className="w-4 h-4" />
              </button>
            </div>

            <Roadmap
              roadmap={roadmap}
              summary={effectiveSummary}
              currentTopicId={currentTopic?.id}
              completedTopicIds={completedIds}
              reviewTopicIds={reviewIds}
              onTopicClick={handleTopicClick}
              error={error}
              onRetry={loadData}
            />

            {topicError && (
              <div className="mt-3 px-3 py-2 rounded-lg bg-rose-400/10 border border-rose-400/20 text-[11px] text-rose-300 flex items-start justify-between gap-2">
                <span>{topicError.message}</span>
                <button
                  type="button"
                  onClick={() => setTopicError(null)}
                  aria-label="Dismiss error"
                  title="Dismiss"
                  className="shrink-0 -mr-1 -mt-1 p-1 rounded text-rose-300/70 hover:text-rose-100 hover:bg-rose-400/15 transition-colors"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            )}

            {reviewList.length > 0 && (
              <div className="mt-4 border-t border-white/[0.06] pt-4">
                <div className="text-[11px] tracking-widest text-white/40 mb-2">NEEDS REVIEW</div>
                <div className="space-y-1.5">
                  {reviewList.slice(0, 5).map(item => (
                    <div key={item.topicId} className="flex items-center gap-2 text-xs">
                      <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${
                        item.priority === 'HIGH' ? 'bg-rose-400' : item.priority === 'MEDIUM' ? 'bg-amber-400' : 'bg-white/20'
                      }`} />
                      <span className="text-white/60 truncate flex-1">{item.topicName}</span>
                      <button
                        onClick={() => handleReviewTopic({ id: item.topicId, title: item.topicName })}
                        className="text-cyan-400/60 hover:text-cyan-400 shrink-0 min-w-[32px] min-h-[32px] flex items-center justify-center"
                      >
                        Review
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            <div className="mt-6 border-t border-white/[0.06] pt-4">
              <button
                onClick={onSwitchPath}
                className="w-full text-xs text-white/40 hover:text-white/60 py-2 rounded-lg border border-white/[0.06] hover:bg-white/[0.02] transition-colors"
              >
                Switch Learning Path
              </button>
            </div>
          </div>
        </aside>

        {/* Mobile overlay */}
        {sidebarOpen && (
          <div className="fixed inset-0 z-20 bg-black/50 lg:hidden" onClick={() => setSidebarOpen(false)} />
        )}

        {/* Main Content */}
        <main className="flex-1 min-w-0 flex flex-col h-screen">
          {/* Header */}
          <div className="border-b border-white/[0.06] px-3 py-2 sm:px-4 sm:py-3">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 min-w-0 sm:gap-3">
                {currentTopic && (
                  <div className="min-w-0">
                    <div className="text-sm font-medium text-white/90 truncate">{currentTopic.title}</div>
                    {position?.stage?.title && (
                      <div className="text-[11px] text-white/40">{position.stage.title}</div>
                    )}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <TeachingProgress teachingState={teachingState} />
              </div>
            </div>
          </div>

          {/* Content Area */}
          <div className="flex-1 overflow-hidden">
            {view === 'quiz' && quizId ? (
              <InlineQuiz
                quizId={quizId}
                onComplete={handleQuizComplete}
                onBack={() => { setView('teacher'); setQuizId(null); }}
              />
            ) : sessionId ? (
              <div className="h-full flex flex-col">
                <div className="flex-1 min-h-0">
                  <AITeacher
                    key={sessionId}
                    sessionId={sessionId}
                    session={session}
                    onStateChange={handleStateChange}
                    onMessage={() => {}}
                  />
                </div>

                {/* Action Bar */}
                <div className="border-t border-white/[0.06] px-3 py-2 sm:px-4 sm:py-3">
                  <div className="flex items-center gap-1.5 flex-wrap sm:gap-2">
                    {(teachingState === 'ready_for_practice' || teachingState === 'completed') && (
                      <>
                        <button
                          onClick={handleStartQuiz}
                          disabled={completing}
                          className="px-2.5 py-1.5 rounded-lg border border-white/[0.08] text-xs text-white/60 hover:text-white/80 hover:bg-white/[0.04] flex items-center gap-1.5 sm:px-3 disabled:opacity-40"
                        >
                          <BookOpen className="w-3.5 h-3.5" /> Quiz
                        </button>
                        <button
                          onClick={handlePractice}
                          disabled={completing}
                          className="px-2.5 py-1.5 rounded-lg border border-cyan-400/20 text-xs text-cyan-400 hover:bg-cyan-400/10 flex items-center gap-1.5 sm:px-3 disabled:opacity-40"
                        >
                          <Code2 className="w-3.5 h-3.5" /> Practice in Code
                        </button>
                      </>
                    )}
                    {teachingState === 'mini_quiz' && (
                      <button
                        onClick={handleStartQuiz}
                        className="px-2.5 py-1.5 rounded-lg bg-cyan-500/15 text-xs text-cyan-400 hover:bg-cyan-500/25 flex items-center gap-1.5 sm:px-3"
                      >
                        <BookOpen className="w-3.5 h-3.5" /> Start Quiz
                      </button>
                    )}
                    {progression?.decision === 'REVIEW' && (
                      <div className="text-xs text-amber-400/70 ml-auto">
                        This topic needs review. Use the teacher to strengthen your understanding.
                      </div>
                    )}
                  </div>
                  {quizError && (
                    <div className="mt-2 px-2 py-1.5 rounded bg-rose-400/10 border border-rose-400/20 text-[11px] text-rose-300 flex items-center justify-between gap-2">
                      <span>{quizError.message}</span>
                      <button
                        type="button"
                        onClick={() => setQuizError(null)}
                        aria-label="Dismiss error"
                        title="Dismiss"
                        className="shrink-0 -my-0.5 -mr-1 p-1 rounded text-rose-300/70 hover:text-rose-100 hover:bg-rose-400/15 transition-colors"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex items-center justify-center py-16 text-sm text-white/40">
                Select a topic from the roadmap to begin.
              </div>
            )}
          </div>
        </main>
      </div>
    </div>
  );
}
