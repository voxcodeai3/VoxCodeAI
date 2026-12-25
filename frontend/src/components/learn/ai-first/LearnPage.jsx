import { useState, useEffect, useCallback } from 'react';
import { useNavigate } from 'react-router-dom';
import { Loader2, ChevronLeft } from 'lucide-react';
import api from '../../../services/api';
import { useAuth } from '../../../context/AuthContext';
import PathSelector from './PathSelector';
import LearningExperience from './LearningExperience';

export default function LearnPage() {
  const navigate = useNavigate();
  const { user } = useAuth();
  const [loading, setLoading] = useState(true);
  const [view, setView] = useState('loading'); // 'loading' | 'paths' | 'learning'
  const [activePathId, setActivePathId] = useState(null);

  const checkState = useCallback(async () => {
    setLoading(true);
    try {
      const [roadmapRes] = await Promise.all([
        api.get('/learning/roadmap/current'),
      ]);

      if (roadmapRes.data.hasActivePath) {
        const pathId = roadmapRes.data.path?.id;
        setActivePathId(pathId);
        setView('learning');
      } else {
        setView('paths');
      }
    } catch {
      setView('paths');
    }
    setLoading(false);
  }, []);

  useEffect(() => { checkState(); }, [checkState]);

  const handleSelectPath = useCallback((path) => {
    setActivePathId(path._id);
    setView('learning');
  }, []);

  const handleSwitchPath = useCallback(() => {
    setActivePathId(null);
    setView('paths');
  }, []);

  if (loading || view === 'loading') {
    return (
      <div className="min-h-screen bg-[#08090d] flex items-center justify-center">
        <div className="flex items-center gap-2 text-white/40">
          <Loader2 className="w-5 h-5 animate-spin" />
          <span className="text-sm">Loading...</span>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-[#08090d] text-white">
      <div className="border-b border-white/[0.06] px-4 py-2.5 flex items-center">
        <button
          type="button"
          onClick={() => navigate('/voxcode')}
          className="flex items-center gap-1.5 text-[11px] text-white/40 hover:text-white/70 transition-colors min-w-[44px] min-h-[32px]"
        >
          <ChevronLeft className="w-3.5 h-3.5" /> Home
        </button>
      </div>

      {view === 'paths' && (
        <div className="px-4 py-8">
          <PathSelector onSelect={handleSelectPath} />
        </div>
      )}

      {view === 'learning' && activePathId && (
        <LearningExperience
          key={activePathId}
          pathId={activePathId}
          onSwitchPath={handleSwitchPath}
        />
      )}
    </div>
  );
}
