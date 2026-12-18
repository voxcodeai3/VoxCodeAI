import { BrowserRouter, Routes, Route, Navigate } from "react-router-dom";
import { useEffect, useState } from "react";
import { AuthProvider, useAuth } from "./context/AuthContext";
import { VoiceProvider } from "./context/VoiceContext";
import api, { backendStatus, subscribeBackendStatus } from "./services/api";
import { ConversationProvider } from "./context/ConversationContext";
import { LearnerProfileProvider } from "./context/LearnerProfileContext";
import { CodingWorkspaceProvider } from "./context/CodingWorkspaceContext";
import { LearningProvider } from "./context/LearningContext";
import { InterviewProvider } from "./context/InterviewContext";
import { AIProvider } from "./context/AIContext";
import { ProjectProvider } from "./context/ProjectContext";
import { VersionProvider } from "./context/VersionContext";
import { CourseProvider } from "./context/CourseContext";
import Signup from "./pages/Signup";
import Login from "./pages/Login";
import VoxCode from "./pages/VoxCode";
import LearningDashboard from "./pages/LearningDashboard";
import Projects from "./pages/Projects";
import OAuthCallback from "./pages/OAuthCallback";
import AuthLoading from "./components/AuthLoading";
import LearnPage from "./components/learn/ai-first/LearnPage";
import LearningPaths from "./pages/LearningPaths";
import LearningPathDetail from "./pages/LearningPathDetail";
import Onboarding from "./pages/Onboarding";
import OnboardingSetup from "./pages/OnboardingSetup";
import HomePage from "./pages/HomePage";
import Admin from "./pages/Admin";
import MiniQuizPage from "./pages/MiniQuizPage";

function MaintenanceScreen() {
  return (
    <div className="min-h-screen bg-[#010208] flex items-center justify-center p-4">
      <div className="max-w-md w-full rounded-2xl border border-amber-400/15 bg-amber-500/[0.04] p-8 text-center">
        <div className="h-12 w-12 rounded-xl bg-amber-500/10 border border-amber-400/20 flex items-center justify-center mx-auto mb-4">
          <span className="text-amber-300 text-xl">🛠</span>
        </div>
        <h2 className="text-white font-semibold mb-2">Maintenance Mode</h2>
        <p className="text-white/50 text-sm leading-relaxed">
          VoxCode is temporarily unavailable for maintenance. Please try again
          later.
        </p>
      </div>
    </div>
  );
}

// Full-screen loading overlay shown ONLY while the backend is activating
// after a cold start (Render free tier spin-up). Renders nothing otherwise,
// so normal UI is completely unaffected.
function BackendStartingOverlay() {
  const [starting, setStarting] = useState(backendStatus.startingUp);

  useEffect(() => {
    return subscribeBackendStatus(() => setStarting(backendStatus.startingUp));
  }, []);

  if (!starting) return null;

  return (
    <div className="fixed inset-0 z-[9999] bg-[#010208] flex flex-col items-center justify-center gap-5 p-4">
      <div className="h-14 w-14 rounded-2xl border border-cyan-400/25 bg-cyan-500/10 flex items-center justify-center">
        <span className="animate-spin text-cyan-300 text-2xl">↻</span>
      </div>
      <div className="text-center">
        <h2 className="text-white font-semibold text-lg mb-1">
          Waking up the server…
        </h2>
        <p className="text-white/50 text-sm max-w-xs leading-relaxed">
          VoxCode is starting after being idle. This usually takes a few
          seconds.
        </p>
      </div>
    </div>
  );
}

function ProtectedRoute({ children }) {
  const { user, loading } = useAuth();
  const [maintenance, setMaintenance] = useState(null);
  const [checkingMaint, setCheckingMaint] = useState(true);

  useEffect(() => {
    if (loading) return;
    if (!user) {
      setCheckingMaint(false);
      return;
    }
    if (user.role === "admin" || user.role === "super_admin") {
      setCheckingMaint(false);
      return;
    }
    api
      .get("/platform/status")
      .then((r) => {
        setMaintenance(r.data?.maintenanceMode === true);
        setCheckingMaint(false);
      })
      .catch(() => setCheckingMaint(false));
  }, [user, loading]);

  if (loading || checkingMaint) return <AuthLoading />;
  if (!user) return <Navigate to="/login" replace />;
  if (maintenance) return <MaintenanceScreen />;
  return children;
}

function ProtectedAdminRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <AuthLoading />;
  if (!user) return <Navigate to="/login" replace />;
  if (user.role !== "admin" && user.role !== "super_admin")
    return <Navigate to="/voxcode" replace />;
  return children;
}

function PublicRoute({ children }) {
  const { user, loading } = useAuth();
  if (loading) return <AuthLoading />;
  if (user) return <Navigate to="/voxcode" replace />;
  return children;
}

function HomeRedirect() {
  const { user, loading } = useAuth();
  if (loading) return <AuthLoading />;
  return <Navigate to={user ? "/voxcode" : "/login"} replace />;
}

function App() {
  return (
    <AuthProvider>
      <BrowserRouter>
        <BackendStartingOverlay />
        <VoiceProvider>
          <ConversationProvider>
            <LearnerProfileProvider>
              <CodingWorkspaceProvider>
                <LearningProvider>
                  <AIProvider>
                    <InterviewProvider>
                      <ProjectProvider>
                        <VersionProvider>
                          <CourseProvider>
                            <Routes>
                                <Route
                                  path="/signup"
                                  element={
                                    <PublicRoute>
                                      <Signup />
                                    </PublicRoute>
                                  }
                                />
                                <Route
                                  path="/login"
                                  element={
                                    <PublicRoute>
                                      <Login />
                                    </PublicRoute>
                                  }
                                />
                                <Route
                                  path="/voxcode"
                                  element={
                                    <ProtectedRoute>
                                      <VoxCode />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/home"
                                  element={
                                    <ProtectedRoute>
                                      <HomePage />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/setup"
                                  element={
                                    <ProtectedRoute>
                                      <OnboardingSetup />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/learning"
                                  element={
                                    <ProtectedRoute>
                                      <LearningDashboard />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/oauth/callback"
                                  element={<OAuthCallback />}
                                />
                                <Route
                                  path="/projects"
                                  element={
                                    <ProtectedRoute>
                                      <Projects />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/learn"
                                  element={
                                    <ProtectedRoute>
                                      <LearnPage />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/learn/onboarding"
                                  element={
                                    <ProtectedRoute>
                                      <Onboarding />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/learn/paths"
                                  element={
                                    <ProtectedRoute>
                                      <LearningPaths />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/learn/path/:id"
                                  element={
                                    <ProtectedRoute>
                                      <LearningPathDetail />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/admin"
                                  element={
                                    <ProtectedAdminRoute>
                                      <Admin />
                                    </ProtectedAdminRoute>
                                  }
                                />
                                <Route
                                  path="/learn/quiz/:quizId"
                                  element={
                                    <ProtectedRoute>
                                      <MiniQuizPage />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route
                                  path="/learn/quiz"
                                  element={
                                    <ProtectedRoute>
                                      <MiniQuizPage />
                                    </ProtectedRoute>
                                  }
                                />
                                <Route path="*" element={<HomeRedirect />} />
                              </Routes>
                          </CourseProvider>
                        </VersionProvider>
                      </ProjectProvider>
                    </InterviewProvider>
                  </AIProvider>
                </LearningProvider>
              </CodingWorkspaceProvider>
            </LearnerProfileProvider>
          </ConversationProvider>
        </VoiceProvider>
      </BrowserRouter>
    </AuthProvider>
  );
}

export default App;
