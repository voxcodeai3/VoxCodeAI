const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { OAuth2Client } = require("google-auth-library");
const crypto = require("crypto");
const User = require("../models/User");
const PendingRegistration = require("../models/PendingRegistration");
const PlatformSettings = require("../models/PlatformSettings");
const emailService = require("../services/emailService");

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE_TTL_MS = 10 * 60 * 1000; // verification code lifetime
const PENDING_TTL_MS = 24 * 60 * 60 * 1000; // how long an unverified signup lives

function getGoogleClient() {
  return new OAuth2Client(
    process.env.GOOGLE_CLIENT_ID,
    process.env.GOOGLE_CLIENT_SECRET,
    process.env.GOOGLE_CALLBACK_URL,
  );
}

function publicUser(user) {
  const isSuper = user.role === "super_admin";
  const perms = isSuper
    ? {
        viewUsers: true,
        viewProgress: true,
        viewAIUsage: true,
        deleteUsers: true,
        manageAdmins: true,
        manageSettings: true,
      }
    : user.role === "admin"
      ? { ...user.adminPermissions }
      : {
          viewUsers: false,
          viewProgress: false,
          viewAIUsage: false,
          deleteUsers: false,
          manageAdmins: false,
          manageSettings: false,
        };
  return {
    id: user._id,
    name: user.name,
    email: user.email,
    avatar: user.avatar || null,
    authProvider: user.authProvider || "local",
    hasPassword: Boolean(user.password),
    googleLinked: Boolean(user.googleId),
    role: user.role || "student",
    permissions: perms,
    emailVerified: user.emailVerified,
  };
}

// A user can sign in with either method once both are configured. Older
// accounts only have one, so the flags above let the UI explain what to do
// instead of showing a generic "invalid password" error.
function isGoogleOnly(user) {
  return !user.password && Boolean(user.googleId || user.authProvider === "google");
}

function signToken(user) {
  return jwt.sign({ userId: user._id }, process.env.JWT_SECRET, {
    expiresIn: "7d",
  });
}

function generateSecureCode() {
  return crypto.randomInt(100000, 1000000).toString();
}

async function hashString(str) {
  return bcrypt.hash(str, 10);
}

// Reject non-string values (e.g. NoSQL operator objects such as { $ne: null })
// before they reach string methods, password hashing/comparison, or queries.
function readString(value) {
  if (value === undefined || value === null) return "";
  return typeof value === "string" ? value : null;
}

const FRONTEND_URL = process.env.FRONTEND_URL || "http://localhost:5173";

function redirectToFrontend(res, { token, user, error, mode }) {
  const params = new URLSearchParams();
  if (mode) params.set("mode", mode);
  if (token) {
    params.set("token", token);
    params.set("id", user.id);
    params.set("name", user.name);
    params.set("email", user.email);
    params.set("role", user.role || "student");
    if (user.avatar) params.set("avatar", user.avatar);
    params.set("authProvider", user.authProvider);
  }
  if (error) {
    params.set("error", error);
  }
  res.redirect(`${FRONTEND_URL}/oauth/callback?${params.toString()}`);
}

async function register(req, res) {
  const body = req.body || {};
  const rawName = readString(body.name);
  const rawEmail = readString(body.email);
  const rawPassword = readString(body.password);
  if (rawName === null || rawEmail === null || rawPassword === null) {
    return res.status(400).json({ message: "Invalid registration details." });
  }
  const name = rawName.trim();
  const email = rawEmail.trim().toLowerCase();
  const password = rawPassword;

  if (!name) {
    return res.status(400).json({ message: "Name is required" });
  }
  if (!email) {
    return res.status(400).json({ message: "Email is required" });
  }
  if (!EMAIL_REGEX.test(email)) {
    return res
      .status(400)
      .json({ message: "Please enter a valid email address" });
  }
  if (!password || password.length < 8) {
    return res
      .status(400)
      .json({ message: "Password must be at least 8 characters long" });
  }

  try {
    try {
      const settings = await PlatformSettings.getSettings();
      if (settings.allowRegistration === false) {
        return res
          .status(403)
          .json({ message: "New student registration is currently disabled." });
      }
    } catch (_) {}

    const existing = await User.findOne({ email }).select("+password");
    if (existing) {
      if (isGoogleOnly(existing)) {
        return res.status(409).json({
          code: "ACCOUNT_EXISTS_GOOGLE",
          message:
            "This email is already registered with Google. Sign in with Google, or use “Forgot password” to set a password for this account.",
        });
      }
      return res
        .status(409)
        .json({ message: "An account with this email already exists" });
    }

    // The account is only created after the OTP is confirmed, so a signup
    // lives in PendingRegistration (never in the users collection) until then.
    const hashedPassword = await bcrypt.hash(password, 10);
    const verificationCode = generateSecureCode();
    const verificationCodeHash = await hashString(verificationCode);
    const now = Date.now();
    const verificationExpiresAt = new Date(now + CODE_TTL_MS);
    const expiresAt = new Date(now + PENDING_TTL_MS);

    const pending = await PendingRegistration.findOne({ email }).select(
      "+verificationLastSentAt",
    );

    if (pending) {
      if (
        pending.verificationLastSentAt &&
        now - pending.verificationLastSentAt < 60000
      ) {
        return res.status(429).json({
          message:
            "A verification code was already sent to this email. Please check your inbox, or wait 60 seconds before requesting a new one.",
        });
      }
      pending.name = name;
      pending.password = hashedPassword;
      pending.verificationCodeHash = verificationCodeHash;
      pending.verificationExpiresAt = verificationExpiresAt;
      pending.verificationAttempts = 0;
      pending.verificationLastSentAt = new Date(now);
      pending.expiresAt = expiresAt;
      await pending.save();
    } else {
      await PendingRegistration.create({
        name,
        email,
        password: hashedPassword,
        verificationCodeHash,
        verificationExpiresAt,
        verificationLastSentAt: new Date(now),
        expiresAt,
      });
    }

    // Log the verification code to the console for development/testing
    // in case the email service is unconfigured.
    console.log(`\n======================================================`);
    console.log(`[OTP] Verification Code for ${email}: ${verificationCode}`);
    console.log(`======================================================\n`);

    // Send verification email in the background to prevent hanging the API response
    // if the email server is slow or unresponsive.
    emailService.sendVerificationEmail(email, verificationCode).catch(err => {
      console.error("Background email send error:", err);
    });

    return res.status(201).json({
      message:
        "Verification code sent. Enter it to finish creating your account.",
    });
  } catch (error) {
    if (error && error.code === 11000) {
      const pendingRace = (error.message || "").includes("pendingregistration");
      return res.status(409).json({
        message: pendingRace
          ? "A verification code was already sent to this email."
          : "An account with this email already exists",
      });
    }
    console.error("Register error:", error);
    return res
      .status(500)
      .json({ message: "Something went wrong on our side. Please try again." });
  }
}

async function login(req, res) {
  const body = req.body || {};
  const rawEmail = readString(body.email);
  const rawPassword = readString(body.password);
  if (rawEmail === null || rawPassword === null) {
    return res.status(400).json({ message: "Email and password must be text." });
  }
  const email = rawEmail.trim().toLowerCase();
  const password = rawPassword;
  const isAdminLogin =
    body.isAdminLogin === true ||
    body.loginType === "admin" ||
    body.role === "admin";

  if (!email || !password) {
    return res.status(400).json({ message: "Email and password are required" });
  }

  try {
    const user = await User.findOne({ email }).select("+password");
    if (!user) {
      // Not registered yet: an unverified signup only exists as a pending
      // record. Confirm the password, then send them to verification.
      const pending = await PendingRegistration.findOne({ email }).select(
        "+password",
      );
      if (pending) {
        const pendingPasswordMatches = await bcrypt.compare(
          password,
          pending.password,
        );
        if (pendingPasswordMatches) {
          return res.status(403).json({
            code: "EMAIL_UNVERIFIED",
            message: "Please verify your email before signing in.",
          });
        }
      }
      return res.status(401).json({ message: "Invalid email or password." });
    }

    if (!user.password) {
      if (isGoogleOnly(user)) {
        return res.status(403).json({
          code: "USE_GOOGLE",
          message:
            "This account was created with Google. Continue with Google below, or choose “Set a password” to add a password to this account.",
        });
      }
      return res.status(401).json({ message: "Invalid email or password." });
    }

    const passwordMatches = await bcrypt.compare(password, user.password);
    if (!passwordMatches) {
      return res.status(401).json({ message: "Invalid email or password." });
    }

    if (user.authProvider === "local" && !user.emailVerified) {
      return res
        .status(403)
        .json({
          code: "EMAIL_UNVERIFIED",
          message: "Please verify your email before signing in.",
        });
    }

    if (isAdminLogin) {
      if (user.role !== "admin" && user.role !== "super_admin") {
        return res
          .status(403)
          .json({ message: "You do not have administrator access." });
      }
    }

    user.lastUsedAt = new Date();
    await user.save();

    const token = signToken(user);

    return res.json({
      message: "Login successful",
      token,
      user: publicUser(user),
    });
  } catch (error) {
    console.error("Login error:", error);
    return res
      .status(500)
      .json({ message: "Something went wrong on our side. Please try again." });
  }
}

async function verifyEmail(req, res) {
  const body = req.body || {};
  const rawEmail = readString(body.email);
  const rawCode = readString(body.code);
  if (rawEmail === null || rawCode === null) {
    return res.status(400).json({ message: "Email and code must be text." });
  }
  const email = rawEmail.trim().toLowerCase();
  const code = rawCode.trim();

  if (!email || !code)
    return res.status(400).json({ message: "Email and code are required." });

  try {
    const pending = await PendingRegistration.findOne({ email }).select(
      "+password +verificationCodeHash +verificationExpiresAt +verificationAttempts",
    );

    if (pending) {
      if (pending.verificationAttempts >= 5) {
        return res
          .status(429)
          .json({
            message: "Too many failed attempts. Please request a new code.",
          });
      }

      if (new Date() > pending.verificationExpiresAt) {
        return res
          .status(400)
          .json({
            message: "Verification code has expired. Please request a new one.",
          });
      }

      const pendingCodeValid = await bcrypt.compare(
        code,
        pending.verificationCodeHash,
      );
      if (!pendingCodeValid) {
        pending.verificationAttempts += 1;
        await pending.save();
        return res.status(400).json({ message: "Invalid verification code." });
      }

      // Code is good: this is the moment the real account comes into
      // existence. Everything before it stayed in PendingRegistration.
      let user;
      try {
        user = await User.create({
          name: pending.name,
          email: pending.email,
          password: pending.password,
          authProvider: "local",
          role: "student",
          emailVerified: true,
          lastUsedAt: new Date(),
        });
      } catch (error) {
        if (error && error.code === 11000) {
          user = await User.findOne({ email: pending.email });
        }
        if (!user) throw error;
      }
      await PendingRegistration.deleteOne({ _id: pending._id });

      const token = signToken(user);
      return res.json({
        message: "Email verified successfully.",
        token,
        user: publicUser(user),
      });
    }

    // Legacy path: accounts created before the pending-registration flow
    // still hold their unverified state on the User document.
    const user = await User.findOne({ email }).select(
      "+password +verificationCodeHash +verificationExpiresAt +verificationAttempts",
    );
    if (!user) return res.status(404).json({ message: "User not found." });
    if (user.emailVerified)
      return res.status(400).json({ message: "Email is already verified." });

    if (!user.verificationCodeHash)
      return res
        .status(400)
        .json({ message: "No verification code requested." });

    if (user.verificationAttempts >= 5) {
      return res
        .status(429)
        .json({
          message: "Too many failed attempts. Please request a new code.",
        });
    }

    if (new Date() > user.verificationExpiresAt) {
      return res
        .status(400)
        .json({
          message: "Verification code has expired. Please request a new one.",
        });
    }

    const isValid = await bcrypt.compare(code, user.verificationCodeHash);
    if (!isValid) {
      user.verificationAttempts += 1;
      await user.save();
      return res.status(400).json({ message: "Invalid verification code." });
    }

    user.emailVerified = true;
    user.verificationCodeHash = undefined;
    user.verificationExpiresAt = undefined;
    user.verificationAttempts = 0;
    user.lastUsedAt = new Date();
    await user.save();

    const token = signToken(user);
    return res.json({
      message: "Email verified successfully.",
      token,
      user: publicUser(user),
    });
  } catch (error) {
    console.error("verifyEmail error:", error);
    return res.status(500).json({ message: "Something went wrong." });
  }
}

async function resendVerification(req, res) {
  const rawEmail = readString((req.body || {}).email);
  if (rawEmail === null) {
    return res.status(400).json({ message: "Email must be text." });
  }
  const email = rawEmail.trim().toLowerCase();
  if (!email) return res.status(400).json({ message: "Email is required." });

  try {
    const pending = await PendingRegistration.findOne({ email }).select(
      "+verificationLastSentAt",
    );

    if (pending) {
      if (
        pending.verificationLastSentAt &&
        new Date() - pending.verificationLastSentAt < 60000
      ) {
        return res
          .status(429)
          .json({
            message: "Please wait 60 seconds before requesting a new code.",
          });
      }

      const verificationCode = generateSecureCode();
      pending.verificationCodeHash = await hashString(verificationCode);
      pending.verificationExpiresAt = new Date(Date.now() + CODE_TTL_MS);
      pending.verificationAttempts = 0;
      pending.verificationLastSentAt = new Date();
      pending.expiresAt = new Date(Date.now() + PENDING_TTL_MS);
      await pending.save();

      console.log(`\n======================================================`);
      console.log(`[OTP] Resent Verification Code for ${pending.email}: ${verificationCode}`);
      console.log(`======================================================\n`);

      emailService.sendVerificationEmail(pending.email, verificationCode).catch(err => {
        console.error("Background email send error:", err);
      });
      return res.json({ message: "A new verification code has been sent." });
    }

    const user = await User.findOne({ email }).select(
      "+verificationLastSentAt",
    );
    if (!user)
      return res.json({
        message: "If this email is registered, a new code has been sent.",
      });
    if (user.emailVerified)
      return res.status(400).json({ message: "Email is already verified." });

    if (
      user.verificationLastSentAt &&
      new Date() - user.verificationLastSentAt < 60000
    ) {
      return res
        .status(429)
        .json({
          message: "Please wait 60 seconds before requesting a new code.",
        });
    }

    const verificationCode = generateSecureCode();
    user.verificationCodeHash = await hashString(verificationCode);
    user.verificationExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
    user.verificationAttempts = 0;
    user.verificationLastSentAt = new Date();
    await user.save();

    console.log(`\n======================================================`);
    console.log(`[OTP] Resent Verification Code for ${user.email}: ${verificationCode}`);
    console.log(`======================================================\n`);

    emailService.sendVerificationEmail(user.email, verificationCode).catch(err => {
      console.error("Background email send error:", err);
    });
    return res.json({ message: "A new verification code has been sent." });
  } catch (error) {
    console.error("resendVerification error:", error);
    return res.status(500).json({ message: "Something went wrong." });
  }
}

async function forgotPassword(req, res) {
  const rawEmail = readString((req.body || {}).email);
  if (rawEmail === null) {
    return res.status(400).json({ message: "Email must be text." });
  }
  const email = rawEmail.trim().toLowerCase();
  if (!email) return res.status(400).json({ message: "Email is required." });

  try {
    const user = await User.findOne({ email }).select("+resetLastSentAt");
    if (!user)
      return res.json({
        message:
          "If this email is registered, a password reset code has been sent.",
      });

    if (user.resetLastSentAt && new Date() - user.resetLastSentAt < 60000) {
      return res
        .status(429)
        .json({
          message: "Please wait 60 seconds before requesting a new code.",
        });
    }

    const resetCode = generateSecureCode();
    user.resetCodeHash = await hashString(resetCode);
    user.resetExpiresAt = new Date(Date.now() + 10 * 60 * 1000);
    user.resetAttempts = 0;
    user.resetLastSentAt = new Date();
    await user.save();

    console.log(`\n======================================================`);
    console.log(`[OTP] Password Reset Code for ${user.email}: ${resetCode}`);
    console.log(`======================================================\n`);

    emailService.sendPasswordResetEmail(user.email, resetCode).catch(err => {
      console.error("Background email send error:", err);
    });
    return res.json({
      message:
        "If this email is registered, a password reset code has been sent.",
    });
  } catch (error) {
    console.error("forgotPassword error:", error);
    return res.status(500).json({ message: "Something went wrong." });
  }
}

async function resetPassword(req, res) {
  const body = req.body || {};
  const rawEmail = readString(body.email);
  const rawCode = readString(body.code);
  const rawNewPassword = readString(body.newPassword);
  if (rawEmail === null || rawCode === null || rawNewPassword === null) {
    return res.status(400).json({ message: "Email, code, and new password must be text." });
  }
  const email = rawEmail.trim().toLowerCase();
  const code = rawCode.trim();
  const newPassword = rawNewPassword;

  if (!email || !code || !newPassword)
    return res
      .status(400)
      .json({ message: "Email, code, and new password are required." });
  if (newPassword.length < 8)
    return res
      .status(400)
      .json({ message: "Password must be at least 8 characters long." });

  try {
    const user = await User.findOne({ email }).select(
      "+password +resetCodeHash +resetExpiresAt +resetAttempts",
    );
    if (!user)
      return res
        .status(400)
        .json({ message: "Invalid or expired reset code." });

    if (!user.resetCodeHash || new Date() > user.resetExpiresAt) {
      return res
        .status(400)
        .json({ message: "Invalid or expired reset code." });
    }

    if (user.resetAttempts >= 5) {
      return res
        .status(429)
        .json({
          message: "Too many failed attempts. Please request a new code.",
        });
    }

    const isValid = await bcrypt.compare(code, user.resetCodeHash);
    if (!isValid) {
      user.resetAttempts += 1;
      await user.save();
      return res.status(400).json({ message: "Invalid verification code." });
    }

    // A Google-only account has no password yet. Setting one here links a
    // local password to the same account, so both sign-in methods work.
    const hadPassword = Boolean(user.password);
    user.password = await hashString(newPassword);
    user.resetCodeHash = undefined;
    user.resetExpiresAt = undefined;
    user.resetAttempts = 0;

    user.emailVerified = true;

    await user.save();

    // Security notification: confirm the change by email. Fire-and-forget so
    // a slow mail server never blocks the response.
    emailService
      .sendPasswordChangedEmail(user.email, { wasSet: !hadPassword })
      .catch(() => {});

    return res.json({
      message: hadPassword
        ? "Password has been successfully reset. Check your inbox for a confirmation email."
        : "Password set successfully. You can now sign in with your email and password. Check your inbox for a confirmation email.",
    });
  } catch (error) {
    console.error("resetPassword error:", error);
    return res.status(500).json({ message: "Something went wrong." });
  }
}

async function me(req, res) {
  try {
    const user = await User.findById(req.user.id).select("+password");
    if (!user) {
      return res.status(401).json({ message: "Invalid or expired session." });
    }
    return res.json({ user: publicUser(user) });
  } catch (error) {
    console.error("Me error:", error);
    return res
      .status(500)
      .json({ message: "Something went wrong on our side. Please try again." });
  }
}

async function googleAuth(req, res) {
  // Remember which portal the user picked. The state is signed so the
  // callback can trust it (and it doubles as OAuth CSRF protection).
  const mode = req.query.mode === "admin" ? "admin" : "student";
  const state = jwt.sign(
    { purpose: "google-oauth", mode },
    process.env.JWT_SECRET,
    { expiresIn: "10m" },
  );

  const client = getGoogleClient();
  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "select_account",
    scope: [
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/userinfo.email",
    ],
    state,
  });
  res.redirect(authUrl);
}

async function googleCallback(req, res) {
  // Recover the portal from the signed state. Links created before this
  // existed have no state and default to the student portal.
  let mode = "student";
  if (req.query.state) {
    try {
      const decoded = jwt.verify(req.query.state, process.env.JWT_SECRET);
      if (decoded?.purpose === "google-oauth" && decoded.mode === "admin") {
        mode = "admin";
      }
    } catch (error) {
      return redirectToFrontend(res, {
        error: "Your sign-in session expired. Please try again.",
        mode,
      });
    }
  }

  const code = req.query.code;
  if (!code) {
    return redirectToFrontend(res, {
      error: "Google authentication was cancelled.",
      mode,
    });
  }

  let idToken;
  try {
    const client = getGoogleClient();
    const { tokens } = await client.getToken(code);
    client.setCredentials(tokens);
    idToken = tokens.id_token;
  } catch (error) {
    console.error("Google token exchange failed:", error.message);
    return redirectToFrontend(res, {
      error: "Unable to authenticate with Google. Please try again.",
      mode,
    });
  }

  let payload;
  try {
    const client = getGoogleClient();
    const ticket = await client.verifyIdToken({
      idToken,
      audience: process.env.GOOGLE_CLIENT_ID,
    });
    payload = ticket.getPayload();
  } catch (error) {
    console.error("Google ID token verification failed:", error.message);
    return redirectToFrontend(res, {
      error: "Unable to authenticate with Google. Please try again.",
      mode,
    });
  }

  if (!payload || !payload.email) {
    return redirectToFrontend(res, {
      error: "Authentication failed. Please try again.",
      mode,
    });
  }

  const googleId = payload.sub;
  const email = (payload.email || "").toLowerCase();
  const name = payload.name || email.split("@")[0];
  const avatar = payload.picture || null;
  // Google only proves ownership of the address when it says it verified it.
  const googleEmailVerified = payload.email_verified !== false;

  try {
    let user = await User.findOne({ email }).select("+password");

    if (!user) {
      // Google proved ownership of this address, so any unverified signup
      // for it is superseded.
      await PendingRegistration.deleteOne({ email });
      user = await User.create({
        name,
        email,
        googleId,
        authProvider: "google",
        avatar,
        emailVerified: googleEmailVerified,
      });
    } else if (user.googleId && user.googleId !== googleId) {
      // The address is already linked to a different Google account.
      return redirectToFrontend(res, {
        error: "Authentication failed. Please try again.",
        mode,
      });
    } else {
      // Link Google to the existing account instead of rejecting it, so an
      // account can use both Google and a password.
      if (user.password && !googleEmailVerified) {
        return redirectToFrontend(res, {
          error: "Please verify your Google email address before signing in.",
          mode,
        });
      }
      if (!user.googleId) {
        user.googleId = googleId;
        user.avatar = user.avatar || avatar;
      }
      // Google has proven ownership, so this also verifies local signups.
      if (googleEmailVerified && !user.emailVerified) {
        user.emailVerified = true;
      }
      // authProvider records how the account was created. A local account
      // keeps "local" even after Google is linked to it.
      user.lastUsedAt = new Date();
      await user.save();
    }

    // The Admin portal matches the password login rule: only admins and
    // super admins may enter through it.
    if (mode === "admin" && user.role !== "admin" && user.role !== "super_admin") {
      return redirectToFrontend(res, {
        error:
          "You do not have administrator access. Sign in through the Student portal instead.",
        mode,
      });
    }

    const token = signToken(user);
    return redirectToFrontend(res, { token, user: publicUser(user), mode });
  } catch (error) {
    console.error("Google callback error:", error);
    return redirectToFrontend(res, {
      error: "Unable to authenticate with Google. Please try again.",
      mode,
    });
  }
}

// Admin-only: reports exactly why email delivery fails on this host
// (connect/auth/send per transport, with timings) and sends a test message
// to the requesting admin's own address.
async function emailDiagnostics(req, res) {
  try {
    const sendTo = req.query.send === "false" ? null : req.user.email;
    const report = await emailService.diagnose(sendTo);
    return res.json(report);
  } catch (error) {
    console.error("emailDiagnostics error:", error);
    return res.status(500).json({ message: "Something went wrong." });
  }
}

module.exports = {
  register,
  login,
  verifyEmail,
  resendVerification,
  forgotPassword,
  resetPassword,
  me,
  googleAuth,
  googleCallback,
  emailDiagnostics,
};
