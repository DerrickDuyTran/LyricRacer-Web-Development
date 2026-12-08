require("dotenv").config();

let axios = require("axios");
const express = require("express");
const session = require("express-session");
const passport = require("passport");
const GoogleStrategy = require("passport-google-oauth20").Strategy;
const {Pool} = require("pg");
const app = express();
const WebSocket = require("ws");

const port = process.env.PORT || 3000;
const isProduction = process.env.NODE_ENV === "production";

let pool;
if (process.env.DATABASE_URL) {
  pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: {rejectUnauthorized: false}
  });
} else {
  pool = new Pool({
    user: process.env.PGUSER,
    host: process.env.PGHOST,
    database: process.env.PGDATABASE,
    password: process.env.PGPASSWORD,
    port: process.env.PGPORT
  });
}

pool.query("SELECT 1").then(() => {
  console.log("Connected to database");
}).catch(error => {
  console.log("Database connection error:", error.message);
});

if (isProduction) {
  app.set("trust proxy", 1);
}

app.use(express.json());

app.use(session({
  secret: process.env.SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: {
    httpOnly: true,
    sameSite: "lax",
    secure: isProduction,
    maxAge: 3600000
  }
}));

app.use(passport.initialize());
app.use(passport.session());

passport.serializeUser((user, done) => {
  done(null, user);
});

passport.deserializeUser((user, done) => {
  done(null, user);
});

passport.use(new GoogleStrategy({clientID: process.env.GOOGLE_CLIENT_ID, clientSecret: process.env.GOOGLE_CLIENT_SECRET, callbackURL: process.env.GOOGLE_CALLBACK_URL}, (accessToken, refreshToken, profile, done) => {
    const user = {
      id: profile.id,
      name: profile.displayName,
      email: profile.emails?.[0]?.value,
      picture: profile.photos?.[0]?.value
    };
    return done(null, user);
  }
));

app.use(express.static("public"));

app.get("/auth/google", passport.authenticate("google", { scope: ["profile", "email"]}));

app.get("/auth/google/callback", passport.authenticate("google", { failureRedirect: "/"}), (req, res) => {res.redirect("/");});

app.get("/api/me", (req, res) => {
  if (req.isAuthenticated()) {
    res.json({
      loggedIn: true,
      user: req.user
    });
  } else {
    res.json({
      loggedIn: false
    });
  }
});

app.get("/api/leaderboard", (req, res) => {
  let track = req.query.track;
  if (typeof track !== "string" || track.trim() === "") {
    res.status(400).json({error: "Enter a song title"});
    return;
  }

  pool.query("SELECT users.name, MAX(scores.score) AS score FROM scores JOIN users ON scores.user_id = users.google_id WHERE LOWER(TRIM(scores.song_title)) = LOWER(TRIM($1)) GROUP BY users.google_id, users.name ORDER BY score DESC, users.name, users.google_id LIMIT 10", [track]).then(result => {
    res.json(result.rows);
  }).catch(error => {
    console.log("Database error:", error.message);
    res.status(500).json({error: "Could not load leaderboard"});
  });
});

app.post("/api/scores", (req, res) => {
  if (!req.user) {
    res.status(401).json({error: "Sign in to save scores"});
    return;
  }

  let songTitle = req.body.songTitle;
  let score = req.body.score;

  if (typeof songTitle !== "string" || songTitle.length === 0 || !Number.isInteger(score)) {
    res.status(400).json({error: "Invalid score data"});
    return;
  }

  let user = req.user;

  pool.query("SELECT google_id FROM users WHERE google_id = $1", [user.id]).then(result => {
    if (result.rows.length === 0) {
      return pool.query("INSERT INTO users (google_id, name) VALUES ($1, $2)", [user.id, user.name]);
    }
  }).then(() => {
    return pool.query("INSERT INTO scores (user_id, song_title, score) VALUES ($1, $2, $3)", [user.id, songTitle, score]);
  }).then(() => {
    res.status(200).json({message: "Score saved"});
  }).catch(error => {
    console.log("Database error:", error.message);
    res.status(500).json({error: "Could not save score"});
  });
});

app.get("/logout", (req, res, next) => {
  req.logout((error) => {
    if (error) {
      return next(error);
    }
    req.session.destroy(() => {
      res.clearCookie("connect.sid");
      res.redirect("/");
    });
  });
});


app.get("/api/song-suggestions", (req, res) => {
  let track = req.query.track;
  if (typeof track !== "string" || track.trim() === "") {
    res.json([]);
    return;
  }

  let artist = typeof req.query.artist === "string" ? req.query.artist : "";
  axios.get("https://itunes.apple.com/search", {
    params: {
      term: (track.trim() + " " + artist.trim()).trim(),
      media: "music",
      entity: "song",
      limit: 10
    }
  }).then(response => {
    let suggestions = [];
    for (let song of response.data.results) {
      suggestions.push({trackName: song.trackName, artistName: song.artistName});
    }
    res.json(suggestions);
  }).catch(() => {
    res.status(502).end();
  });
});

app.get("/api/lyrics", (req, res) => {
  let track = req.query.track;
  let artist = req.query.artist;
  if (typeof track !== "string" || track.trim() === "") {
    res.status(400).json({error: "Enter a song title"});
    return;
  }

  let url = "https://lrclib.net/api/search?track_name=" + track;
  if (typeof artist === "string" && artist.length > 0) {
    url += "&artist_name=" + artist;
  }

  axios(url, {
    headers: {"Lrclib-Client": "LyricRacer v1.0.0 (https://github.com/DerrickDuyTran/LyricRacer-Web-Development)"}
  }).then(response => {
    let results = response.data;

    let syncedLyrics;
    for (let result of results) {
      if (result.syncedLyrics) {
        syncedLyrics = result.syncedLyrics;
        break;
      }
    }
    if (syncedLyrics === undefined) {
      res.status(404).json({error: "No timed lyrics found"});
      return;
    }
    res.status(200).json({
      syncedLyrics: syncedLyrics
    });
  }).catch(error => {
    console.log(error);
    res.status(502).json({error: "Could not connect to LRCLIB"});
  });
});

app.get("/api/youtube", async (req, res) => {
  let track = req.query.track;
  let artist = req.query.artist || "";
  if (typeof track !== "string" || track.trim() === "") {
    return res.status(400).json({error: "Enter a song title"});
  }
  let baseQuery = `${track} ${artist}`.trim();

  try {
    let audioResponse = await axios.get("https://www.googleapis.com/youtube/v3/search", {
      params: {
        part: "snippet",
        q: `${baseQuery} lyrics`,
        type: "video",
        maxResults: 1,
        key: process.env.YOUTUBE_API_KEY
      }
    }
  );
  let audioVideo = audioResponse.data.items[0];
  if (!audioVideo) {
    return res.status(404).json({
      error: "Could not find YouTube videos"
    });
  }

  res.json({
    audioVideoId: audioVideo.id.videoId,
    audioTitle: audioVideo.snippet.title,
  });
  } catch (error) {
    console.log("YouTube API error:");
    console.log(error.response?.data || error.message);
    res.status(502).json({error: "Could not connect to YouTube"});
  }
});

const server = app.listen(port, () => {
  console.log(`Listening on port ${port}`);
});

const wss = new WebSocket.Server({ server: server });
let rooms = {};
const playbackSpeeds = [0.25, 0.5, 0.75, 1.0, 1.25, 1.5, 1.75, 2.0];

function makeCode() {
  let letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
  let code = "";

  while (code === "" || rooms[code]) {
    code = "";
    for (let i = 0; i < 4; i++) {
      code += letters[Math.floor(Math.random() * letters.length)];
    }
  }
  return code;
}

function clamp(value, max) {
  value = Number(value);

  if (isNaN(value)) {
    return 0;
  }
  return Math.min(Math.max(value, 0), max);
}

function sendRoom(room) {
  let players = [];

  for (let player of room.players) {
    players.push({
      name: player.name,
      progress: player.progress,
      wpm: player.wpm,
      accuracy: player.accuracy,
      score: player.score,
      finished: player.finished,
      playbackSpeed: room.playbackSpeed
    });
  }

  for (let i = 0; i < room.players.length; i++) {
    let socket = room.players[i].ws;

    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify({
        type: "room",
        code: room.code,
        status: room.status,
        you: i,
        players: players,
        winners: room.winners || []
      }));
    }
  }
}

function joinRoom(ws, msg) {
  let code = "";
  if (typeof msg.code === "string") {
    code = msg.code.trim().toUpperCase();
  }

  if (code === "") {
    code = makeCode();
    rooms[code] = {code: code, status: "lobby", players: []};
  }

  let room = rooms[code];

  if (!room) {
    ws.send(JSON.stringify({type: "error", error: "Room not found"}));
    return;
  }

  if (room.status === "playing" || room.players.length >= 4) {
    ws.send(JSON.stringify({type: "error", error: "Room full or game in progress"}));
    return;
  }

  let name = String(msg.name || "Guest").substring(0, 20);
  let player = {ws: ws, name: name, progress: 0, wpm: 0, accuracy: 0, score: 0, finished: false};

  room.players.push(player);
  ws.room = room;
  ws.player = player;
  sendRoom(room);
}

function startGame(ws, msg) {
  let room = ws.room;

  if (room.players[0] !== ws.player || room.status === "playing") {
    return;
  }

  let track = String(msg.track || "").trim();
  let playbackSpeed = Number(msg.playbackSpeed);

  if (!playbackSpeeds.includes(playbackSpeed)) {
    playbackSpeed = 1.0;
  }

  room.playbackSpeed = playbackSpeed;

  if (track === "") {
    ws.send(JSON.stringify({type: "error", error: "Enter a song title before starting"}));
    return;
  }

  if (typeof msg.videoId !== "string" || msg.videoId.trim() === "") {
    ws.send(JSON.stringify({type: "error", error: "Could not load the song audio."}));
    return;
  }

  room.status = "playing";
  room.winners = [];
  for (let player of room.players) {
    player.progress = 0;
    player.wpm = 0;
    player.accuracy = 0;
    player.score = 0;
    player.finished = false;
  }

  for (let player of room.players) {
    player.ws.send(JSON.stringify({
      type: "start",
      track: String(msg.track || "").substring(0, 100),
      artist: String(msg.artist || "").substring(0, 100),
      videoId: msg.videoId,
      playbackSpeed: room.playbackSpeed
    }));
  }
  sendRoom(room);
}

function updateProgress(ws, msg) {
  let room = ws.room;
  let player = ws.player;

  if (room.status !== "playing") {
    return;
  }

  player.progress = clamp(msg.progress, 1);
  player.wpm = clamp(msg.wpm, 400);
  player.accuracy = clamp(msg.accuracy, 100);
  player.score = clamp(msg.score, 1000000);
  sendRoom(room);
}

function checkFinished(room) {
  if (room.status !== "playing") {
    return;
  }

  for (let player of room.players) {
    if (!player.finished) {
      return;
    }
  }
  room.status = "finished";
  if (room.players.length >= 2) {
    let bestScore = room.players[0].score;
    room.winners = [];
    for (let player of room.players) {
      if (player.score > bestScore) {
        bestScore = player.score;
        room.winners = [player.name];
      } else if (player.score === bestScore) {
        room.winners.push(player.name);
      }
    }
  }
}

function sendChat(ws, msg) {
  let room = ws.room;
  let text = String(msg.text || "").trim().substring(0, 200);
  let now = Date.now();

  if (text === "") {
    return;
  }
  if (ws.lastChat && now - ws.lastChat < 500) {
    return;
  }
  ws.lastChat = now;

  let data = JSON.stringify({
    type: "chat",
    name: ws.player.name,
    text: text
  });

  for (let player of room.players) {
    if (player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(data);
    }
  }
}

wss.on("connection", ws => {
  ws.on("message", data => {
    let msg;

    try {
      msg = JSON.parse(data);
    } catch (error) {
      return;
    }

    if (msg.type === "join" && !ws.room) {
      joinRoom(ws, msg);
    } else if (msg.type === "start" && ws.room) {
      startGame(ws, msg);
    } else if (msg.type === "progress" && ws.room) {
      updateProgress(ws, msg);
    } else if (msg.type === "finish" && ws.room && ws.room.status === "playing") {
      ws.player.finished = true;
      ws.player.progress = 1;
      checkFinished(ws.room);
      sendRoom(ws.room);
    } else if (msg.type === "chat" && ws.room) {
      sendChat(ws, msg);
    }
  });

  ws.on("close", () => {
    let room = ws.room;

    if (!room) {
      return;
    }

    room.players = room.players.filter(player => player !== ws.player);

    if (room.players.length === 0) {
      delete rooms[room.code];
    } else {
      checkFinished(room);
      sendRoom(room);
    }
  });
});