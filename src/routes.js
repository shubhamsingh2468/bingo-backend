import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import express from 'express';
import jwt from 'jsonwebtoken';
import mongoose from 'mongoose';
import { GameEntry, PaymentRequest, Room, Transaction, User } from './models.js';
import {
  getBoard,
  getLeaderboard,
  getRoom,
  getRooms,
  getTournament,
  getUserEntry,
  joinRoom,
  publishWalletUpdate,
} from './gameEngine.js';

export const router = express.Router();

const adminAccountTelegramId = '__good_bingo_admin__';
const superAdminAccountTelegramId = '__good_bingo_super_admin__';

// Older deployments can retain a non-sparse unique email index on users.
export function internalAccountEmail(telegramId) {
  const identifier = createHash('sha256').update(telegramId).digest('hex');
  return `${identifier}@accounts.good-bingo.invalid`;
}

export function authenticate(req, res, next) {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, '');
  if (!token) return res.status(401).json({ error: 'Authentication required.' });
  try {
    const payload = jwt.verify(token, process.env.JWT_SECRET);
    req.userId = payload.sub;
    return next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired session.' });
  }
}

export async function requireSuperAdmin(req, res, next) {
  try {
    const user = await User.findById(req.userId).select('role');
    if (!user || user.role !== 'SUPER_ADMIN') {
      return res.status(403).json({ error: 'Super admin access required.' });
    }
    return next();
  } catch (error) {
    return next(error);
  }
}

export function isSuperAdminAccessKeyValid(candidate, expected = process.env.SUPER_ADMIN_ACCESS_KEY) {
  if (typeof candidate !== 'string' || typeof expected !== 'string' || !expected) return false;
  const candidateBytes = Buffer.from(candidate);
  const expectedBytes = Buffer.from(expected);
  return candidateBytes.length === expectedBytes.length && timingSafeEqual(candidateBytes, expectedBytes);
}

export function getSuperAdminAccessKey(environment = process.env) {
  if (environment.SUPER_ADMIN_ACCESS_KEY) return environment.SUPER_ADMIN_ACCESS_KEY;
  return environment.NODE_ENV === 'production' ? undefined : environment.ADMIN_ACCESS_KEY;
}

router.post('/auth/demo', async (req, res, next) => {
  try {
    if (process.env.NODE_ENV === 'production' || process.env.ENABLE_DEMO_AUTH === 'false') {
      return res.status(403).json({ error: 'Demo sign-in is disabled.' });
    }
    const username = typeof req.body.username === 'string'
      ? req.body.username.trim().replace(/[^a-zA-Z0-9_]/g, '').slice(0, 24)
      : '';
    const telegramId = typeof req.body.telegramId === 'string' ? req.body.telegramId : '';
    if (!username || !telegramId || telegramId.length > 64) {
      return res.status(400).json({ error: 'A valid demo username and Telegram ID are required.' });
    }
    if (telegramId === adminAccountTelegramId || telegramId === superAdminAccountTelegramId) {
      return res.status(403).json({ error: 'This account is reserved for admin sign-in.' });
    }
    const initialBalance = Number(process.env.DEMO_STARTING_BALANCE || 646);
    const user = await User.findOneAndUpdate(
      { telegramId },
      {
        $setOnInsert: {
          username,
          telegramId,
          email: internalAccountEmail(telegramId),
          walletBalance: initialBalance,
        },
      },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    const token = jwt.sign({ sub: String(user._id) }, process.env.JWT_SECRET, { expiresIn: '7d' });
    return res.json({ token, user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
});

router.post('/auth/super-admin', async (req, res, next) => {
  try {
    const accessKey = getSuperAdminAccessKey();
    if (!accessKey) {
      return res.status(503).json({ error: 'Super admin sign-in is not configured. Set SUPER_ADMIN_ACCESS_KEY in the backend environment.' });
    }
    if (!isSuperAdminAccessKeyValid(req.body?.accessKey, accessKey)) {
      return res.status(401).json({ error: 'Invalid super admin access key.' });
    }
    const user = await User.findOneAndUpdate(
      { telegramId: superAdminAccountTelegramId },
      { $set: { role: 'SUPER_ADMIN' }, $setOnInsert: {
        username: 'super_admin',
        telegramId: superAdminAccountTelegramId,
        email: internalAccountEmail(superAdminAccountTelegramId),
        walletBalance: 0,
      } },
      { new: true, upsert: true, setDefaultsOnInsert: true },
    );
    const token = jwt.sign({ sub: String(user._id) }, process.env.JWT_SECRET, { expiresIn: '7d' });
    return res.json({ token, user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
});

router.get('/me', authenticate, async (req, res, next) => {
  try {
    const user = await User.findById(req.userId).select('-__v');
    if (!user) return res.status(404).json({ error: 'User not found.' });
    return res.json({ user: publicUser(user) });
  } catch (error) {
    return next(error);
  }
});

router.get('/rooms', authenticate, async (_req, res, next) => {
  try {
    return res.json({ rooms: await getRooms() });
  } catch (error) {
    return next(error);
  }
});

router.get('/rooms/:roomId', authenticate, async (req, res, next) => {
  try {
    const room = await getRoom(req.params.roomId);
    return room ? res.json({ room }) : res.status(404).json({ error: 'Room not found.' });
  } catch (error) {
    return next(error);
  }
});

router.get('/rooms/:roomId/cards/:cardNumber', authenticate, async (req, res, next) => {
  try {
    const cardNumber = Number(req.params.cardNumber);
    const room = await getRoom(req.params.roomId);
    if (!room) return res.status(404).json({ error: 'Room not found.' });
    if (!Number.isInteger(cardNumber) || cardNumber < 1 || cardNumber > 600) {
      return res.status(400).json({ error: 'Card number must be between 1 and 600.' });
    }
    return res.json({ ...await getBoard(cardNumber), taken: room.takenCards.includes(cardNumber) });
  } catch (error) {
    return next(error);
  }
});

router.post('/rooms/:roomId/join', authenticate, async (req, res, next) => {
  try {
    const user = await User.findById(req.userId);
    if (!user) return res.status(401).json({ error: 'User not found.' });
    if (user.status === 'SUSPENDED') return res.status(403).json({ error: 'This account is suspended.' });
    const idempotencyKey = req.headers['idempotency-key'] || req.body.idempotencyKey || randomUUID();
    const result = await joinRoom({
      roomId: req.params.roomId,
      user,
      cardNumbers: req.body.cardNumbers,
      idempotencyKey,
    });
    const updatedUser = await User.findById(user._id).select('-__v');
    return res.status(result.repeated ? 200 : 201).json({
      entry: result.entry,
      room: result.room,
      user: publicUser(updatedUser),
      repeated: result.repeated,
    });
  } catch (error) {
    return next(error);
  }
});

router.get('/rooms/:roomId/entry', authenticate, async (req, res, next) => {
  try {
    const result = await getUserEntry(req.params.roomId, req.userId);
    return result ? res.json(result) : res.status(404).json({ error: 'No entry found for this round.' });
  } catch (error) {
    return next(error);
  }
});

router.get('/leaderboard', authenticate, async (req, res, next) => {
  try {
    const period = String(req.query.period || 'WEEKLY').toUpperCase();
    if (!['DAILY', 'WEEKLY', 'LAST_WEEK'].includes(period)) {
      return res.status(400).json({ error: 'Period must be DAILY, WEEKLY, or LAST_WEEK.' });
    }
    return res.json({ period, players: await getLeaderboard(period) });
  } catch (error) {
    return next(error);
  }
});

router.get('/tournament', authenticate, async (_req, res, next) => {
  try {
    return res.json(await getTournament());
  } catch (error) {
    return next(error);
  }
});

router.get('/transactions', authenticate, async (req, res, next) => {
  try {
    const transactions = await Transaction.find({ userId: req.userId })
      .select('roomId roundNumber type amount description createdAt')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ transactions });
  } catch (error) {
    return next(error);
  }
});

router.post('/payments/deposits', authenticate, async (req, res, next) => {
  try {
    const amount = Number(req.body?.amount);
    const providerReference = typeof req.body?.providerReference === 'string'
      ? req.body.providerReference.trim().slice(0, 120)
      : '';
    if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000 || !Number.isInteger(amount * 100)) {
      return res.status(400).json({ error: 'Deposit amount must be between 0.01 and 1,000,000 ETB.' });
    }
    if (!providerReference) return res.status(400).json({ error: 'A payment reference is required for verification.' });
    const user = await User.findOne({ _id: req.userId, role: 'PLAYER', status: { $ne: 'SUSPENDED' } }).select('_id');
    if (!user) return res.status(403).json({ error: 'An active player account is required.' });
    const rawIdempotencyKey = req.get('Idempotency-Key') || req.body?.idempotencyKey;
    const idempotencyKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
    if (idempotencyKey.length < 8 || idempotencyKey.length > 100) {
      return res.status(400).json({ error: 'A valid payment idempotency key is required.' });
    }
    const existing = await PaymentRequest.findOne({ userId: req.userId, idempotencyKey });
    if (existing) {
      if (existing.type !== 'DEPOSIT' || existing.amount !== amount || existing.providerReference !== providerReference) {
        return res.status(409).json({ error: 'This idempotency key was already used for a different payment request.' });
      }
      return res.json({
        request: { id: String(existing._id), type: existing.type, amount: existing.amount, status: existing.status },
        repeated: true,
      });
    }
    const request = await PaymentRequest.create({
      userId: req.userId,
      type: 'DEPOSIT',
      amount,
      providerReference,
      idempotencyKey,
    });
    return res.status(201).json({
      request: { id: String(request._id), type: request.type, amount: request.amount, status: request.status },
      repeated: false,
    });
  } catch (error) {
    if (error.code === 11000) {
      const rawReference = req.body?.providerReference;
      const expectedReference = typeof rawReference === 'string' ? rawReference.trim().slice(0, 120) : '';
      const existing = await PaymentRequest.findOne({
        userId: req.userId,
        idempotencyKey: req.get('Idempotency-Key') || req.body?.idempotencyKey,
      });
      if (existing?.type === 'DEPOSIT' && existing.amount === Number(req.body?.amount) &&
        existing.providerReference === expectedReference) {
        return res.json({
          request: { id: String(existing._id), type: existing.type, amount: existing.amount, status: existing.status },
          repeated: true,
        });
      }
      return res.status(409).json({ error: 'This payment request has already been submitted.' });
    }
    return next(error);
  }
});

router.post('/payments/withdrawals', authenticate, async (req, res, next) => {
  const amount = Number(req.body?.amount);
  const payoutDestination = typeof req.body?.payoutDestination === 'string'
    ? req.body.payoutDestination.trim().slice(0, 200)
    : '';
  if (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000 || !Number.isInteger(amount * 100)) {
    return res.status(400).json({ error: 'Withdrawal amount must be between 0.01 and 1,000,000 ETB.' });
  }
  if (payoutDestination.length < 6) {
    return res.status(400).json({ error: 'A valid payout destination is required.' });
  }
  const rawIdempotencyKey = req.get('Idempotency-Key') || req.body?.idempotencyKey;
  const idempotencyKey = typeof rawIdempotencyKey === 'string' ? rawIdempotencyKey.trim() : '';
  if (idempotencyKey.length < 8 || idempotencyKey.length > 100) {
    return res.status(400).json({ error: 'A valid payment idempotency key is required.' });
  }
  const session = await mongoose.startSession();
  let request;
  let repeated = false;
  try {
    await session.withTransaction(async () => {
      const existing = await PaymentRequest.findOne({ userId: req.userId, idempotencyKey }).session(session);
      if (existing) {
        if (existing.type !== 'WITHDRAWAL' || existing.amount !== amount || existing.payoutDestination !== payoutDestination) {
          throw Object.assign(new Error('This idempotency key was already used for a different payment request.'), { status: 409 });
        }
        request = existing;
        repeated = true;
        return;
      }
      const user = await User.findOneAndUpdate(
        { _id: req.userId, role: 'PLAYER', status: { $ne: 'SUSPENDED' }, walletBalance: { $gte: amount } },
        { $inc: { walletBalance: -amount } },
        { new: true, session },
      );
      if (!user) throw Object.assign(new Error('Insufficient balance or account unavailable.'), { status: 409 });
      [request] = await PaymentRequest.create([{
        userId: req.userId,
        type: 'WITHDRAWAL',
        amount,
        idempotencyKey,
        payoutDestination,
      }], { session });
      await Transaction.create([{
        userId: req.userId,
        type: 'WITHDRAWAL',
        amount: -amount,
        paymentRequestId: request._id,
        idempotencyKey: `payment:withdrawal:${request._id}`,
        description: `Withdrawal request ${request._id}`,
      }], { session });
    });
    await publishWalletUpdate(req.userId);
    return res.status(201).json({
      request: { id: String(request._id), type: request.type, amount: request.amount, status: request.status },
      repeated,
    });
  } catch (error) {
    if (error.code === 11000) {
      const existing = await PaymentRequest.findOne({ userId: req.userId, idempotencyKey });
      if (existing?.type === 'WITHDRAWAL' && existing.amount === amount && existing.payoutDestination === payoutDestination) {
        return res.json({
          request: { id: String(existing._id), type: existing.type, amount: existing.amount, status: existing.status },
          repeated: true,
        });
      }
      return res.status(409).json({ error: 'This payment request has already been submitted.' });
    }
    return next(error);
  } finally {
    await session.endSession();
  }
});

router.get('/payments/mine', authenticate, async (req, res, next) => {
  try {
    const requests = await PaymentRequest.find({ userId: req.userId })
      .select('type amount status providerReference reviewNote createdAt reviewedAt')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();
    return res.json({ requests });
  } catch (error) {
    return next(error);
  }
});

export function publicUser(user) {
  return {
    id: String(user._id),
    username: user.username,
    role: user.role || 'PLAYER',
    status: user.status || 'ACTIVE',
    walletBalance: user.walletBalance,
    stats: user.stats,
    tournamentPoints: user.tournamentPoints,
    tournamentWins: user.tournamentWins,
  };
}
