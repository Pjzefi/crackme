"use strict";
const express = require("express");
const http    = require("http");
const path    = require("path");
const { Server } = require("socket.io");

const app = express();
app.use(express.static(path.join(__dirname, "public")));

const server = http.createServer(app);
const io     = new Server(server);

const games = {}; // pin -> { hostId, codeLen, players: [] }

io.on("connection", (socket) => {

  // ── HOST creates a game ──────────────────────────────────────────
  socket.on("host:create", ({ codeLen }) => {
    let pin;
    do { pin = String(1000 + Math.floor(Math.random() * 9000)); } while (games[pin]);
    games[pin] = { hostId: socket.id, codeLen: codeLen || 4, players: [] };
    socket.data.hostPin = pin;
    socket.emit("host:created", { pin });
  });

  // ── PLAYER joins ─────────────────────────────────────────────────
  socket.on("player:join", ({ pin, name }) => {
    pin = String(pin || "");
    const g = games[pin];
    if (!g) { socket.emit("player:error", { reason: "notfound" }); return; }
    if (g.started) { socket.emit("player:error", { reason: "started" }); return; }

    const cleanName = String(name || "").trim().slice(0, 16) || "Player";
    // Check duplicate name
    if (g.players.find(p => p.name.toLowerCase() === cleanName.toLowerCase())) {
      socket.emit("player:error", { reason: "dupname" }); return;
    }

    socket.data.playerPin = pin;
    socket.join(pin);
    g.players.push({ id: socket.id, name: cleanName, code: "", ready: false, solved: false, guesses: 0 });

    socket.emit("player:joined", { name: cleanName, codeLen: g.codeLen });
    // tell host
    io.to(g.hostId).emit("host:playerJoined", { id: socket.id, name: cleanName });
    // tell all players the updated list
    io.to(pin).emit("room:players", { players: g.players.map(p => ({ name: p.name, ready: p.ready })) });
  });

  // ── PLAYER submits their secret code ─────────────────────────────
  socket.on("player:setCode", ({ code }) => {
    const pin = socket.data.playerPin;
    const g = games[pin]; if (!g) return;
    const p = g.players.find(x => x.id === socket.id);
    if (!p) return;
    p.code = String(code).slice(0, g.codeLen);
    p.ready = true;
    socket.emit("player:codeSet");
    io.to(g.hostId).emit("host:playerReady", { name: p.name });
    io.to(pin).emit("room:players", { players: g.players.map(p => ({ name: p.name, ready: p.ready })) });
  });

  // ── HOST starts the game ─────────────────────────────────────────
  socket.on("host:start", () => {
    const pin = socket.data.hostPin;
    const g = games[pin]; if (!g) return;
    if (g.players.length < 2) return;

    g.started = true;
    // Assign targets: player i cracks player (i+1)%n
    g.players.forEach((p, i) => {
      p.targetId = g.players[(i + 1) % g.players.length].id;
      p.targetName = g.players[(i + 1) % g.players.length].name;
    });

    // Tell each player who they're cracking
    g.players.forEach(p => {
      io.to(p.id).emit("game:start", {
        targetName: p.targetName,
        players: g.players.map(x => ({ name: x.name, solved: false, guesses: 0 }))
      });
    });
    socket.emit("host:gameStarted", {
      players: g.players.map(p => ({ name: p.name, targetName: p.targetName, solved: false, guesses: 0 }))
    });
  });

  // ── PLAYER submits a guess ───────────────────────────────────────
  socket.on("player:guess", ({ guess }) => {
    const pin = socket.data.playerPin;
    const g = games[pin]; if (!g || !g.started) return;
    const guesser = g.players.find(x => x.id === socket.id);
    const target  = g.players.find(x => x.id === guesser.targetId);
    if (!guesser || !target || guesser.solved) return;

    const fb = calcFeedback(target.code, String(guess));
    const solved = fb.every(f => f === "correct");
    guesser.guesses++;
    if (solved) guesser.solved = true;

    // send result back to guesser
    socket.emit("game:guessResult", { guess, feedback: fb, solved, guesses: guesser.guesses });

    // broadcast updated scores to everyone
    const scores = g.players.map(p => ({ name: p.name, solved: p.solved, guesses: p.guesses }));
    io.to(pin).emit("game:scores", { scores });
    io.to(g.hostId).emit("game:scores", { scores });

    // check if all solved
    if (g.players.every(p => p.solved)) {
      const results = [...g.players].sort((a,b) => a.guesses - b.guesses);
      io.to(pin).emit("game:over", { results: results.map(p => ({ name: p.name, guesses: p.guesses })) });
      io.to(g.hostId).emit("game:over", { results: results.map(p => ({ name: p.name, guesses: p.guesses })) });
    }
  });

  // ── DISCONNECT ───────────────────────────────────────────────────
  socket.on("disconnect", () => {
    const hp = socket.data.hostPin;
    if (hp && games[hp] && games[hp].hostId === socket.id) {
      io.to(hp).emit("player:msg", { type: "hostLeft" });
      delete games[hp];
    }
    const pp = socket.data.playerPin;
    if (pp && games[pp]) {
      const g = games[pp];
      const p = g.players.find(x => x.id === socket.id);
      if (p) {
        io.to(g.hostId).emit("host:playerLeft", { name: p.name });
        if (!g.started) {
          g.players = g.players.filter(x => x.id !== socket.id);
          io.to(pp).emit("room:players", { players: g.players.map(p => ({ name: p.name, ready: p.ready })) });
        }
      }
    }
  });
});

function calcFeedback(secret, guess) {
  const res = Array(guess.length).fill("absent");
  const su  = Array(guess.length).fill(false);
  const gu  = Array(guess.length).fill(false);
  for (let i = 0; i < guess.length; i++)
    if (guess[i] === secret[i]) { res[i] = "correct"; su[i] = gu[i] = true; }
  for (let i = 0; i < guess.length; i++) {
    if (gu[i]) continue;
    for (let j = 0; j < secret.length; j++)
      if (!su[j] && guess[i] === secret[j]) { res[i] = "present"; su[j] = true; break; }
  }
  return res;
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log("CrackTheCode running on port " + PORT));

// Keep-alive: prevent Render free tier from sleeping during active sessions
const http2 = require("http");
setInterval(() => {
  const host = process.env.RENDER_EXTERNAL_URL;
  if (host) {
    try { http2.get(host); } catch(e) {}
  }
}, 14 * 60 * 1000); // ping every 14 minutes
