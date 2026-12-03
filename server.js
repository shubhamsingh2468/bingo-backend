import dns from 'node:dns/promises';
dns.setServers(['8.8.8.8', '1.1.1.1']);

import cors from 'cors';
import 'dotenv/config';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { createServer } from 'node:http';
import { Server } from 'socket.io';
import { superAdminRouter } from './src/adminRoutes.js';
import { attachSocketServer, claimBingo, ensureRooms, markNumber, startGameEngine } from './src/gameEngine.js';
import { GameEntry, Room, User } from './src/models.js';
import { publicUser, router } from './src/routes.js';

for (const name of ['MONGODB_URI', 'JWT_SECRET']) {
  if (!process.env[name]) throw new Error(`${name} must be configured.`);
}

const app = express();
const server = createServer(app);
const origins = process.env.CLIENT_ORIGIN?.split(',').map((origin) => origin.trim()) || ['*'];
const io = new Server(server, {
  cors: { origin: origins.includes('*') ? '*' : origins, methods: ['GET', 'POST'] },
});

app.use(cors({ origin: origins.includes('*') ? '*' : origins }));
app.use(express.json({ limit: '100kb' }));
app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/api', router);
app.use('/api/admin', superAdminRouter);

app.use((error, _req, res, _next) => {
  if (error.status) return res.status(error.status).json({ error: error.message });
  console.error('Request failed:', error);
  return res.status(500).json({ error: 'Internal server error.' });
});

io.use(async (socket, next) => {
  try {
    const payload = jwt.verify(socket.handshake.auth?.token, process.env.JWT_SECRET);
    const user = await User.findById(payload.sub);
    if (!user) return next(new Error('User session not found.'));
    socket.data.user = publicUser(user);
    next();
  } catch {
    next(new Error('Authentication required.'));
  }
});

io.on('connection', (socket) => {
  socket.join(socket.data.user.id);
  if (socket.data.user.role === 'SUPER_ADMIN') socket.join('super-admins');
  socket.on('lobby:join', () => socket.join('lobby'));
  socket.on('room:join', async ({ roomId } = {}, acknowledge = () => {}) => {
    try {
      if (typeof roomId !== 'string') throw Object.assign(new Error('Room ID is required.'), { status: 400 });
      const room = await Room.findById(roomId).select('roundNumber');
      const entry = room && await GameEntry.findOne({
        roomId,
        roundNumber: room.roundNumber,
        userId: socket.data.user.id,
      });
      if (!entry) throw Object.assign(new Error('Join the room before subscribing.'), { status: 403 });
      await socket.join(roomId);
      acknowledge({ ok: true });
    } catch (error) {
      acknowledge({ ok: false, error: error.message });
    }
  });
  socket.on('game:mark', async (payload = {}, acknowledge = () => {}) => {
    try {
      const result = await markNumber({ ...payload, userId: socket.data.user.id });
      acknowledge({ ok: true, ...result });
    } catch (error) {
      acknowledge({ ok: false, error: error.message });
    }
  });
  socket.on('game:bingo', async (payload = {}, acknowledge = () => {}) => {
    try {
      const result = await claimBingo({ ...payload, userId: socket.data.user.id });
      acknowledge({ ok: true, ...result });
    } catch (error) {
      acknowledge({ ok: false, error: error.message });
    }
  });
});

attachSocketServer(io);

await mongoose.connect(process.env.MONGODB_URI);
console.log(`MongoDB connected (${mongoose.connection.name}).`);
await ensureRooms();
server.listen(Number(process.env.PORT || 4000), '0.0.0.0', async () => {
  console.log(`GOOD BINGO API listening on http://0.0.0.0:${process.env.PORT || 4000}`);
  startGameEngine();
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await mongoose.disconnect();
    server.close(() => process.exit(0));
  });
}