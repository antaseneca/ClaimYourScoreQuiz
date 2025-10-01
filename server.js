// server.js (fixed)
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');
const { parse } = require('csv-parse/sync');
const crypto = require('crypto');

const app = express();
// Skip ngrok browser warning
app.use((req, res, next) => {
  res.setHeader('ngrok-skip-browser-warning', 'true');
  next();
});
const server = http.createServer(app);
const io = new Server(server);

// --- Configuration ---
const PORT = process.env.PORT || 3000;

// Generate a simple admin token (for local use)
const ADMIN_TOKEN = process.env.ADMIN_TOKEN || crypto.randomBytes(8).toString('hex');
console.log(`Admin token for this session: ${ADMIN_TOKEN}`);

// Load questions from CSV
let QUESTIONS = [];
try {
  const file = fs.readFileSync(path.join(__dirname, 'questions.csv'));
  const records = parse(file, { columns: true });
  QUESTIONS = records.map(r => ({
    id: parseInt(r.id, 10),
    text: r.text,
    answer: r.answer
  }));
  console.log(`Loaded ${QUESTIONS.length} questions from CSV`);
} catch (error) {
  console.error('Error loading questions CSV:', error);
  // Create default questions if CSV fails
  QUESTIONS = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    text: `Question ${i + 1}`,
    answer: `answer${i + 1}`
  }));
  console.log('Using default questions due to CSV error');
}

// --- Load teams from CSV ---
let TEAMS = [];
try {
  const teamsFile = fs.readFileSync(path.join(__dirname, 'teams.csv'));
  const teamRecords = parse(teamsFile, { columns: true });
  TEAMS = teamRecords.map(r => ({ id: parseInt(r.id, 10), name: r.name }));
  console.log(`Loaded ${TEAMS.length} teams from CSV`);
} catch (err) {
  console.error('Error loading teams CSV:', err);
  // fallback: 12 generic teams
  TEAMS = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, name: `Team ${i + 1}` }));
  console.log('Using default team names due to CSV error');
}

const NUM_TEAMS = TEAMS.length; // dynamic now
const NUM_QUESTIONS = QUESTIONS.length;

const scores = {};
for (const t of TEAMS) scores[t.id] = 0;

function getLeaderboard() {
  // returns array sorted descending [{id,name,score}, ...]
  const arr = TEAMS.map(t => ({ id: t.id, name: t.name, score: scores[t.id] || 0 }));
  arr.sort((a,b) => b.score - a.score || a.id - b.id);
  return arr;
}

// --- State for each question: {owner: teamId|null, claimedAt: timestamp|null} ---
const questions = Array.from({ length: NUM_QUESTIONS }, () => ({
  owner: null,
  claimedAt: null
}));

// Answer submission locks to prevent race conditions (not used heavily here but left for safety)
const answerLocks = new Map();

// Serve static client
app.use(express.static(path.join(__dirname, 'public')));

// Simple API to get current state (optional)
app.get('/state', (req, res) => {
  res.json({
    questions,
    allQuestions: QUESTIONS.map(q => ({ id: q.id, text: q.text })),
    leaderboard: getLeaderboard(),
    scores
  });
});

// Admin API with token validation
app.get('/admin/state', (req, res) => {
  const token = req.query.token;
  if (token !== ADMIN_TOKEN) {
    return res.status(403).json({ error: 'Invalid admin token' });
  }
  res.json({
    questions,
    allQuestions: QUESTIONS.map(q => ({ id: q.id, text: q.text })),
    quizActive
  });
});

// Fallback route
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Simple validation function for admin actions
const validateAdmin = (payload) => {
  return payload && payload.token === ADMIN_TOKEN;
};

// Input sanitization function
const sanitizeInput = (input) => {
  if (typeof input !== 'string') {
    input = String(input);
  }
  return input.replace(/[<>]/g, '').trim();
};

// Prevent immediate double-entry: store last submission timestamp per team
const lastSubmissionAt = {};
// We'll enforce 10s minimum gap (the "one chance per turn" + 10s window)
const SUBMISSION_COOLDOWN_MS = 10000;

// Quiz timing
let quizActive = false;
let quizTimer = null;
const QUIZ_DURATION_MS = 15 * 60 * 1000; // 15 minutes

// Connection error handling
io.engine.on("connection_error", (err) => {
  console.log("Connection error:", err);
});

io.on('connection', (socket) => {
  console.log('A user connected:', socket.id);

  // Immediately send quizStatus and leaderboard+scores so pages like leaderboard.html can render right away
  socket.emit('quizStatus', { active: quizActive });
  socket.emit('state', {
    questions,
    allQuestions: QUESTIONS.map(q => ({ id: q.id, text: q.text })),
    leaderboard: getLeaderboard(),
    scores
  });

  // Client asks for initial state
  socket.on('getState', () => {
    socket.emit('state', {
      questions,
      allQuestions: QUESTIONS.map(q => ({ id: q.id, text: q.text })),
      leaderboard: getLeaderboard(),
      scores
    });
  });

  // Team submits an answer
  // Payload: { team: number (1..NUM_TEAMS), qno: number (1..NUM_QUESTIONS), answer: string }
  socket.on('submitAnswer', (payload) => {
    if (!quizActive) {
      socket.emit('submitResult', { success: false, reason: 'Quiz not active' });
      return;
    }

    const team = parseInt(payload.team, 10);
    const qno = parseInt(payload.qno, 10);
    let answer = (payload.answer || '').toString();
    answer = sanitizeInput(answer);

    if (!team || team < 1 || team > NUM_TEAMS || !qno || qno < 1 || qno > NUM_QUESTIONS) {
      socket.emit('submitResult', { success: false, reason: 'Invalid team or question number' });
      return;
    }

    // enforce single chance per "turn" by cooldown
    const now = Date.now();
    const last = lastSubmissionAt[team] || 0;
    if (now - last < SUBMISSION_COOLDOWN_MS) {
      socket.emit('submitResult', { success: false, reason: 'Please wait before submitting again' });
      return;
    }

    // mark as used right away
    lastSubmissionAt[team] = now;

    // Check if question already claimed
    const idx = qno - 1;
    if (questions[idx].owner) {
      socket.emit('submitResult', { success: false, reason: 'Already claimed', claimedBy: questions[idx].owner });
      return;
    }

    // Normalize answers for comparison
    function normalize(s) {
      return s.toString().trim().toLowerCase().replace(/\s+/g, ' ');
    }

    if (normalize(answer) === normalize(QUESTIONS[idx].answer)) {
      // Correct: claim it and add score +1
      questions[idx].owner = team;
      questions[idx].claimedAt = Date.now();
      scores[team] = (scores[team] || 0) + 1;

      // Broadcast updated state: claim + scores + leaderboard
      io.emit('questionClaimed', { qno, team, claimedAt: questions[idx].claimedAt });
      io.emit('scoreUpdate', { scores }); // raw map
      io.emit('leaderboard', getLeaderboard());

      socket.emit('submitResult', { success: true, message: 'Correct! You claimed the question.', qno, team });
    } else {
      // Wrong -> no penalty (score +0)
      socket.emit('submitResult', { success: false, reason: 'Wrong answer' });
    }
  });

  // Start Quiz with admin validation
  socket.on('startQuiz', (payload) => {
    if (!validateAdmin(payload)) {
      socket.emit('error', { message: 'Admin token required' });
      return;
    }
    if (quizActive) return;
    quizActive = true;
    io.emit('quizStatus', { active: quizActive });

    // start auto-stop timer
    if (quizTimer) clearTimeout(quizTimer);
    quizTimer = setTimeout(() => {
      quizActive = false;
      io.emit('quizStatus', { active: quizActive });
      io.emit('finalResults', { leaderboard: getLeaderboard(), scores });
      console.log('Quiz auto-stopped after duration');
    }, QUIZ_DURATION_MS);

    console.log('Quiz started by admin.');
  });

  // Stop Quiz with admin validation
  socket.on('stopQuiz', (payload) => {
    if (!validateAdmin(payload)) {
      socket.emit('error', { message: 'Admin token required' });
      return;
    }
    if (quizTimer) {
      clearTimeout(quizTimer);
      quizTimer = null;
    }
    quizActive = false;
    io.emit('quizStatus', { active: quizActive });
    io.emit('finalResults', { leaderboard: getLeaderboard(), scores });
    console.log('Quiz stopped by admin.');
  });

  // Reset Board with admin validation
  socket.on('resetBoard', (payload) => {
    if (!validateAdmin(payload)) {
      socket.emit('error', { message: 'Admin token required' });
      return;
    }
    quizActive = false;
    if (quizTimer) { clearTimeout(quizTimer); quizTimer = null; }
    for (let i = 0; i < questions.length; i++) {
      questions[i].owner = null;
      questions[i].claimedAt = null;
    }
    // reset scores to zero
    for (const k of Object.keys(scores)) scores[k] = 0;

    io.emit('boardReset');
    io.emit('scoreUpdate', { scores });
    io.emit('leaderboard', getLeaderboard());
    io.emit('quizStatus', { active: quizActive });
    console.log('Board has been reset by admin.');
  });

  socket.on('disconnect', (reason) => {
    console.log('A user disconnected:', socket.id, reason);
  });

  // Handle client errors
  socket.on('error', (error) => {
    console.error('Client error:', error);
  });
});

server.listen(PORT, () => {
  const ip = require('os').networkInterfaces();
  const localIP = Object.values(ip)
    .flat()
    .find((details) => details.family === 'IPv4' && !details.internal)?.address || 'localhost';

  console.log(`Quiz-grid running at:`);
  console.log(`Admin Access (Board View): http://${localIP}:${PORT}/board.html`);
  console.log(`Leaderboard: http://${localIP}:${PORT}/leaderboard.html`);
  console.log(`Peserta Access (Team Page): http://${localIP}:${PORT}/team.html`);
  console.log(`Main Grid View (Optional): http://${localIP}:${PORT}/index.html`);
  console.log(`Admin Token: ${ADMIN_TOKEN}`);
});

// Graceful shutdown handling
process.on('SIGINT', () => {
  console.log('\nShutting down gracefully...');
  server.close(() => {
    console.log('Server closed');
    process.exit(0);
  });
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error);
  server.close(() => {
    process.exit(1);
  });
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason);
  server.close(() => {
    process.exit(1);
  });
});

app.get('/teams', (req, res) => {
  res.json(TEAMS);
});
