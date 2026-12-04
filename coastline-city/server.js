const express = require("express");
const http = require("node:http");
const path = require("node:path");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 32_000,
  pingInterval: 25_000,
  pingTimeout: 20_000
});

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = 16;
const validZones = new Set(["city", "diner", "hotel", "fuel"]);
const rooms = new Map();

app.disable("x-powered-by");
app.get("/health", (_req, res) => res.status(200).json({ ok: true, game: "coastline-city" }));
app.use(express.static(path.join(__dirname, "public"), { maxAge: "1h", etag: true }));
app.use("/vendor", express.static(path.join(__dirname, "node_modules", "three", "build"), {
  immutable: true,
  maxAge: "1d",
  fallthrough: false
}));

function cleanName(value) {
  const name = String(value || "").replace(/[<>\u0000-\u001f]/g, "").trim().slice(0, 18);
  return name || `Wanderer${Math.floor(10 + Math.random() * 90)}`;
}

function cleanRoom(value) {
  const room = String(value || "COAST").toUpperCase().replace(/[^A-Z0-9-]/g, "").slice(0, 10);
  return room || "COAST";
}

function boundedNumber(value, low, high, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(low, Math.min(high, number)) : fallback;
}

function snapshot(player) {
  return {
    id: player.id,
    name: player.name,
    color: player.color,
    zone: player.zone,
    x: player.x,
    z: player.z,
    yaw: player.yaw,
    action: player.action,
    updatedAt: player.updatedAt
  };
}

function roomCount(code) {
  return rooms.get(code)?.size || 0;
}

function leaveRoom(socket) {
  const code = socket.data.room;
  if (!code) return;
  const room = rooms.get(code);
  if (room) {
    room.delete(socket.id);
    if (room.size === 0) rooms.delete(code);
  }
  socket.to(code).emit("player:left", { id: socket.id, count: roomCount(code) });
  socket.leave(code);
  socket.data.room = null;
}

io.on("connection", (socket) => {
  socket.data.room = null;
  socket.data.lastMove = 0;
  socket.data.lastChat = 0;

  socket.on("room:join", (payload = {}, reply = () => {}) => {
    leaveRoom(socket);
    const code = cleanRoom(payload.room);
    let room = rooms.get(code);
    if (!room) {
      room = new Map();
      rooms.set(code, room);
    }
    if (room.size >= MAX_PLAYERS) {
      reply({ ok: false, reason: "full" });
      if (room.size === 0) rooms.delete(code);
      return;
    }

    const palette = ["#ff9d70", "#8cbbff", "#c1a1ff", "#ffd166", "#5ed2bc", "#f18db9"];
    const color = palette[Math.floor(Math.random() * palette.length)];
    const player = {
      id: socket.id,
      name: cleanName(payload.name),
      color,
      zone: "city",
      x: boundedNumber(payload.x, -75, 75, Math.random() * 16 - 8),
      z: boundedNumber(payload.z, -48, 42, -2),
      yaw: 0,
      action: "idle",
      updatedAt: Date.now()
    };

    socket.data.room = code;
    socket.data.player = player;
    socket.join(code);
    const others = [...room.values()].map(snapshot);
    room.set(socket.id, player);
    reply({ ok: true, room: code, players: others, count: room.size, self: snapshot(player) });
    socket.to(code).emit("player:joined", snapshot(player));
    io.to(code).emit("room:count", { count: room.size });
  });

  socket.on("player:move", (payload = {}) => {
    const code = socket.data.room;
    const room = code && rooms.get(code);
    const player = room?.get(socket.id);
    const now = Date.now();
    if (!player || now - socket.data.lastMove < 45) return;
    socket.data.lastMove = now;

    player.x = boundedNumber(payload.x, -88, 88, player.x);
    player.z = boundedNumber(payload.z, -78, 78, player.z);
    player.yaw = boundedNumber(payload.yaw, -Math.PI * 4, Math.PI * 4, player.yaw);
    player.zone = validZones.has(payload.zone) ? payload.zone : "city";
    player.action = ["idle", "walk", "jog", "wave", "eat", "rest", "talk", "dance"].includes(payload.action)
      ? payload.action
      : "idle";
    player.updatedAt = now;
  });

  socket.on("chat:send", (payload = {}) => {
    const code = socket.data.room;
    const player = socket.data.player;
    if (!code || !player || Date.now() - socket.data.lastChat < 800) return;
    const message = String(payload.message || "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 140);
    if (!message) return;
    socket.data.lastChat = Date.now();
    io.to(code).emit("chat:message", {
      id: socket.id,
      name: player.name,
      message,
      zone: player.zone,
      at: Date.now()
    });
  });

  socket.on("activity:send", (payload = {}) => {
    const code = socket.data.room;
    const player = socket.data.player;
    const type = ["meal", "rest", "beach", "drink", "wave", "dance"].includes(payload.type) ? payload.type : null;
    if (!code || !player || !type) return;
    io.to(code).emit("room:activity", { id: socket.id, name: player.name, type, zone: player.zone });
  });

  socket.on("disconnect", () => leaveRoom(socket));
});

const broadcastTimer = setInterval(() => {
  for (const [code, room] of rooms) {
    if (room.size) io.to(code).emit("world:state", [...room.values()].map(snapshot));
  }
}, 100);

server.listen(PORT, "0.0.0.0", () => {
  console.log(`Coastline City is listening on ${PORT}`);
});

function shutDown() {
  clearInterval(broadcastTimer);
  io.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on("SIGTERM", shutDown);
process.on("SIGINT", shutDown);
