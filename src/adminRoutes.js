import express from 'express';
import mongoose from 'mongoose';
import os from 'node:os';
import { AdminAlert, AdminAuditLog, AdminSettings, GameEntry, PaymentRequest, Room, Transaction, User } from './models.js';
import { authenticate, requireSuperAdmin } from './routes.js';
import { getRoom, getRooms, publishLobby, publishWalletUpdate } from './gameEngine.js';

export const superAdminRouter = express.Router();
superAdminRouter.use(authenticate, requireSuperAdmin);

const allowedStakes = [10, 20, 50, 100, 500, 1000];
const transactionTypes = ['STAKE', 'PAYOUT', 'DEPOSIT', 'WITHDRAWAL', 'REFUND'];

function asyncRoute(handler) {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

function audit(actorId, action, targetType, targetId, details = {}) {
  return AdminAuditLog.create({ actorId, action, targetType, targetId: String(targetId), details });
}

function validId(id) {
  return mongoose.isValidObjectId(id);
}

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

superAdminRouter.get('/dashboard', asyncRoute(async (_req, res) => {
  const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const cpuInfo = os.cpus();
  const cpuPercent = cpuInfo.length ? Math.round(cpuInfo.reduce((total, core) => {
    const coreTotal = Object.values(core.times).reduce((sum, duration) => sum + duration, 0);
    return total + (coreTotal ? 1 - core.times.idle / coreTotal : 0);
  }, 0) * 100 / cpuInfo.length) : 0;
  const [rooms, [money = {}], hourly, pendingDeposits, approvedWithdrawals, pendingWithdrawals, openAlerts, ping] = await Promise.all([
    getRooms(),
    Transaction.aggregate([{
      $group: {
        _id: null,
        deposits: { $sum: { $cond: [{ $eq: ['$type', 'DEPOSIT'] }, '$amount', 0] } },
        stakes: { $sum: { $cond: [{ $eq: ['$type', 'STAKE'] }, { $abs: '$amount' }, 0] } },
        payouts: { $sum: { $cond: [{ $eq: ['$type', 'PAYOUT'] }, '$amount', 0] } },
      },
    }]),
    Transaction.aggregate([
      { $match: { createdAt: { $gte: dayAgo } } },
      {
        $group: {
          _id: { $dateToString: { format: '%Y-%m-%dT%H', date: '$createdAt', timezone: 'UTC' } },
          players: { $addToSet: '$userId' },
          stakes: { $sum: { $cond: [{ $eq: ['$type', 'STAKE'] }, { $abs: '$amount' }, 0] } },
          payouts: { $sum: { $cond: [{ $eq: ['$type', 'PAYOUT'] }, '$amount', 0] } },
        },
      },
    ]),
    PaymentRequest.countDocuments({ type: 'DEPOSIT', status: 'PENDING' }),
    PaymentRequest.aggregate([
      { $match: { type: 'WITHDRAWAL', status: 'APPROVED' } },
      { $group: { _id: null, amount: { $sum: '$amount' } } },
    ]),
    PaymentRequest.aggregate([
      { $match: { type: 'WITHDRAWAL', status: 'PENDING' } },
      { $group: { _id: null, amount: { $sum: '$amount' } } },
    ]),
    AdminAlert.countDocuments({ status: 'OPEN' }),
    (async () => {
      const startedAt = Date.now();
      await mongoose.connection.db.admin().ping();
      return Date.now() - startedAt;
    })(),
  ]);

  const hours = [];
  const now = new Date();
  for (let offset = 23; offset >= 0; offset -= 1) {
    const date = new Date(now.getTime() - offset * 60 * 60 * 1000);
    hours.push(date.toISOString().slice(0, 13));
  }
  const hourlyByKey = new Map(hourly.map((item) => [item._id, item]));
  const activity = hours.map((key) => {
    const item = hourlyByKey.get(key);
    return {
      hour: key.slice(11, 13) + ':00',
      players: item?.players.length ?? 0,
      revenue: (item?.stakes ?? 0) - (item?.payouts ?? 0),
    };
  });
  const memoryPercent = Math.round((1 - os.freemem() / os.totalmem()) * 100);
  const [settings, recentTransactions] = await Promise.all([
    AdminSettings.findById('global').lean(),
    Transaction.find().sort({ createdAt: -1 }).limit(8).populate('userId', 'username').lean(),
  ]);

  res.json({
    finance: {
      totalDeposits: money.deposits ?? 0,
      totalWithdrawals: approvedWithdrawals[0]?.amount ?? 0,
      netHouseProfit: (money.stakes ?? 0) - (money.payouts ?? 0),
      pendingPayouts: pendingWithdrawals[0]?.amount ?? 0,
    },
    rooms,
    activity,
    systemHealth: {
      cpuPercent,
      memoryPercent,
      databaseLatencyMs: ping,
      databaseStatus: 'CONNECTED',
      paymentGatewayStatus: 'NOT_INTEGRATED',
    },
    alerts: {
      pendingDepositVerifications: pendingDeposits,
      openFraudAlerts: openAlerts,
    },
    recentTransactions: recentTransactions.map((transaction) => ({
      id: String(transaction._id),
      username: transaction.userId?.username || 'Unknown',
      type: transaction.type,
      amount: transaction.amount,
      description: transaction.description,
      createdAt: transaction.createdAt,
    })),
    controls: {
      botsAvailable: false,
      botParticipation: 'DISABLED',
      winRateAlertThreshold: settings?.winRateAlertThreshold ?? 0.8,
      minimumGamesForWinRateAlert: settings?.minimumGamesForWinRateAlert ?? 20,
    },
  });
}));

superAdminRouter.get('/rooms', asyncRoute(async (_req, res) => {
  res.json({ rooms: await getRooms() });
}));

superAdminRouter.patch('/rooms/:roomId/stake', asyncRoute(async (req, res) => {
  if (!validId(req.params.roomId)) return res.status(400).json({ error: 'Invalid room ID.' });
  const stake = Number(req.body?.stake);
  if (!allowedStakes.includes(stake)) {
    return res.status(400).json({ error: `Stake must be one of ${allowedStakes.join(', ')} ETB.` });
  }
  const room = await Room.findById(req.params.roomId);
  if (!room) return res.status(404).json({ error: 'Room not found.' });
  if (room.status !== 'WAITING' || await GameEntry.exists({ roomId: room._id, roundNumber: room.roundNumber })) {
    return res.status(409).json({ error: 'A room stake can only change between rounds before players join.' });
  }
  const previousStake = room.stake;
  let updatedRoom;
  try {
    updatedRoom = await Room.findOneAndUpdate(
      { _id: room._id, status: 'WAITING', stake: previousStake },
      { $set: { stake } },
      { new: true, runValidators: true },
    );
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ error: 'Another room already uses that stake.' });
    throw error;
  }
  if (!updatedRoom) return res.status(409).json({ error: 'The room started changing; refresh and try again.' });
  await audit(req.userId, 'ROOM_STAKE_UPDATED', 'Room', updatedRoom._id, { previousStake, stake });
  await publishLobby();
  res.json({ room: await getRoom(updatedRoom._id) });
}));

superAdminRouter.get('/users', asyncRoute(async (req, res) => {
  const rawSearch = typeof req.query.search === 'string' ? req.query.search.trim().slice(0, 80) : '';
  const search = rawSearch ? {
    $or: [
      { username: { $regex: escapeRegex(rawSearch), $options: 'i' } },
      { telegramId: { $regex: escapeRegex(rawSearch), $options: 'i' } },
    ],
  } : {};
  const page = Math.max(1, Math.min(10000, Number(req.query.page) || 1));
  const limit = Math.max(1, Math.min(50, Number(req.query.limit) || 20));
  const [users, total] = await Promise.all([
    User.find({ role: 'PLAYER', ...search })
      .select('username telegramId walletBalance status stats createdAt')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .lean(),
    User.countDocuments({ role: 'PLAYER', ...search }),
  ]);
  res.json({
    users: users.map((user) => ({ ...user, status: user.status || 'ACTIVE', id: String(user._id), _id: undefined })),
    page,
    limit,
    total,
  });
}));

superAdminRouter.get('/users/:userId', asyncRoute(async (req, res) => {
  if (!validId(req.params.userId)) return res.status(400).json({ error: 'Invalid user ID.' });
  const user = await User.findOne({ _id: req.params.userId, role: 'PLAYER' })
    .select('username telegramId walletBalance status stats createdAt')
    .lean();
  if (!user) return res.status(404).json({ error: 'Player not found.' });
  const transactions = await Transaction.find({ userId: user._id }).sort({ createdAt: -1 }).limit(20).lean();
  res.json({
    user: { ...user, status: user.status || 'ACTIVE', id: String(user._id), _id: undefined },
    transactions: transactions.map((item) => ({ ...item, id: String(item._id), _id: undefined })),
  });
}));

superAdminRouter.patch('/users/:userId/status', asyncRoute(async (req, res) => {
  if (!validId(req.params.userId)) return res.status(400).json({ error: 'Invalid user ID.' });
  const status = req.body?.status;
  if (!['ACTIVE', 'SUSPENDED'].includes(status)) {
    return res.status(400).json({ error: 'Status must be ACTIVE or SUSPENDED.' });
  }
  const user = await User.findOneAndUpdate(
    { _id: req.params.userId, role: 'PLAYER' },
    { $set: { status } },
    { new: true, runValidators: true },
  ).select('username status');
  if (!user) return res.status(404).json({ error: 'Player not found.' });
  await audit(req.userId, `PLAYER_${status}`, 'User', user._id, { username: user.username });
  res.json({ user: { id: String(user._id), username: user.username, status: user.status } });
}));

superAdminRouter.get('/transactions', asyncRoute(async (req, res) => {
  const type = typeof req.query.type === 'string' ? req.query.type.toUpperCase() : '';
  if (type && !transactionTypes.includes(type)) {
    return res.status(400).json({ error: 'Unsupported transaction type.' });
  }
  const transactions = await Transaction.find(type ? { type } : {})
    .sort({ createdAt: -1 })
    .limit(100)
    .populate('userId', 'username')
    .lean();
  res.json({
    transactions: transactions.map((item) => ({
      id: String(item._id),
      username: item.userId?.username || 'Unknown',
      type: item.type,
      amount: item.amount,
      description: item.description,
      createdAt: item.createdAt,
    })),
  });
}));

superAdminRouter.get('/payments', asyncRoute(async (req, res) => {
  const filter = {};
  if (['DEPOSIT', 'WITHDRAWAL'].includes(req.query.type)) filter.type = req.query.type;
  if (['PENDING', 'APPROVED', 'REJECTED'].includes(req.query.status)) filter.status = req.query.status;
  const requests = await PaymentRequest.find(filter)
    .sort({ createdAt: -1 })
    .limit(100)
    .populate('userId', 'username telegramId')
    .populate('reviewedBy', 'username')
    .lean();
  res.json({
    requests: requests.map((item) => ({
      id: String(item._id),
      username: item.userId?.username || 'Unknown',
      telegramId: item.userId?.telegramId || '',
      type: item.type,
      amount: item.amount,
      status: item.status,
      providerReference: item.providerReference || '',
      payoutDestination: item.payoutDestination || '',
      settlementReference: item.settlementReference || '',
      reviewNote: item.reviewNote || '',
      createdAt: item.createdAt,
      reviewedAt: item.reviewedAt,
    })),
  });
}));

superAdminRouter.post('/payments/:paymentId/review', asyncRoute(async (req, res) => {
  if (!validId(req.params.paymentId)) return res.status(400).json({ error: 'Invalid payment request ID.' });
  const status = req.body?.status;
  const reviewNote = typeof req.body?.reviewNote === 'string' ? req.body.reviewNote.trim().slice(0, 500) : '';
  const settlementReference = typeof req.body?.settlementReference === 'string'
    ? req.body.settlementReference.trim().slice(0, 120)
    : '';
  if (!['APPROVED', 'REJECTED'].includes(status)) {
    return res.status(400).json({ error: 'Review status must be APPROVED or REJECTED.' });
  }

  const session = await mongoose.startSession();
  let updatedRequest;
  try {
    await session.withTransaction(async () => {
      const request = await PaymentRequest.findOne({ _id: req.params.paymentId, status: 'PENDING' }).session(session);
      if (!request) throw Object.assign(new Error('Payment request is missing or already reviewed.'), { status: 409 });
      if (request.type === 'WITHDRAWAL' && status === 'APPROVED' && settlementReference.length < 6) {
        throw Object.assign(new Error('A payout settlement reference is required before marking a withdrawal paid.'), { status: 400 });
      }
      if (request.type === 'DEPOSIT' && status === 'APPROVED') {
        await User.updateOne({ _id: request.userId }, { $inc: { walletBalance: request.amount } }, { session });
        await Transaction.create([{
          userId: request.userId,
          type: 'DEPOSIT',
          amount: request.amount,
          paymentRequestId: request._id,
          idempotencyKey: `payment:deposit:${request._id}`,
          description: `Verified deposit ${request.providerReference || String(request._id)}`,
        }], { session });
      }
      if (request.type === 'WITHDRAWAL' && status === 'REJECTED') {
        await User.updateOne({ _id: request.userId }, { $inc: { walletBalance: request.amount } }, { session });
        await Transaction.create([{
          userId: request.userId,
          type: 'REFUND',
          amount: request.amount,
          paymentRequestId: request._id,
          idempotencyKey: `payment:refund:${request._id}`,
          description: `Refund for rejected withdrawal ${request._id}`,
        }], { session });
      }
      request.status = status;
      request.reviewNote = reviewNote;
      request.settlementReference = settlementReference || undefined;
      request.reviewedBy = req.userId;
      request.reviewedAt = new Date();
      await request.save({ session });
      updatedRequest = await PaymentRequest.findById(request._id).session(session);
      await AdminAuditLog.create([{
        actorId: req.userId,
        action: `PAYMENT_${status}`,
        targetType: 'PaymentRequest',
        targetId: String(request._id),
        details: { type: request.type, amount: request.amount, reviewNote, settlementReference },
      }], { session });
    });
  } finally {
    await session.endSession();
  }
  if ((updatedRequest.type === 'DEPOSIT' && status === 'APPROVED') ||
    (updatedRequest.type === 'WITHDRAWAL' && status === 'REJECTED')) {
    await publishWalletUpdate(updatedRequest.userId);
  }
  res.json({ request: { id: String(updatedRequest._id), status: updatedRequest.status } });
}));

superAdminRouter.get('/alerts', asyncRoute(async (req, res) => {
  const status = ['OPEN', 'REVIEWED', 'RESOLVED'].includes(req.query.status) ? req.query.status : undefined;
  const alerts = await AdminAlert.find(status ? { status } : {})
    .sort({ createdAt: -1 })
    .limit(100)
    .populate('userId', 'username telegramId')
    .lean();
  res.json({
    alerts: alerts.map((item) => ({
      id: String(item._id),
      category: item.category,
      severity: item.severity,
      message: item.message,
      username: item.userId?.username || '',
      telegramId: item.userId?.telegramId || '',
      status: item.status,
      createdAt: item.createdAt,
    })),
  });
}));

superAdminRouter.patch('/alerts/:alertId', asyncRoute(async (req, res) => {
  if (!validId(req.params.alertId)) return res.status(400).json({ error: 'Invalid alert ID.' });
  const status = req.body?.status;
  if (!['REVIEWED', 'RESOLVED'].includes(status)) {
    return res.status(400).json({ error: 'Alert status must be REVIEWED or RESOLVED.' });
  }
  const alert = await AdminAlert.findByIdAndUpdate(
    req.params.alertId,
    { $set: { status, reviewedBy: req.userId, reviewedAt: new Date() } },
    { new: true, runValidators: true },
  );
  if (!alert) return res.status(404).json({ error: 'Alert not found.' });
  await audit(req.userId, `ALERT_${status}`, 'AdminAlert', alert._id);
  res.json({ alert: { id: String(alert._id), status: alert.status } });
}));

superAdminRouter.get('/settings', asyncRoute(async (_req, res) => {
  const settings = await AdminSettings.findById('global').lean();
  res.json({
    winRateAlertThreshold: settings?.winRateAlertThreshold ?? 0.8,
    minimumGamesForWinRateAlert: settings?.minimumGamesForWinRateAlert ?? 20,
    botsAvailable: false,
    botParticipation: 'DISABLED',
  });
}));

superAdminRouter.get('/fairness/review', asyncRoute(async (_req, res) => {
  const settings = await AdminSettings.findById('global').lean();
  const threshold = settings?.winRateAlertThreshold ?? 0.8;
  const minimumGames = settings?.minimumGamesForWinRateAlert ?? 20;
  const users = await User.find({
    role: 'PLAYER',
    'stats.gamesPlayed': { $gte: minimumGames },
    $expr: { $gte: [{ $divide: ['$stats.wins', '$stats.gamesPlayed'] }, threshold] },
  })
    .select('username telegramId stats')
    .sort({ 'stats.wins': -1 })
    .limit(100)
    .lean();
  res.json({
    threshold,
    minimumGames,
    players: users.map((user) => ({
      id: String(user._id),
      username: user.username,
      telegramId: user.telegramId,
      gamesPlayed: user.stats.gamesPlayed,
      wins: user.stats.wins,
      winRate: user.stats.wins / user.stats.gamesPlayed,
    })),
  });
}));

superAdminRouter.patch('/settings', asyncRoute(async (req, res) => {
  const threshold = Number(req.body?.winRateAlertThreshold);
  const minimumGames = Number(req.body?.minimumGamesForWinRateAlert);
  if (!Number.isFinite(threshold) || threshold < 0.1 || threshold > 1 ||
    !Number.isInteger(minimumGames) || minimumGames < 1 || minimumGames > 10000) {
    return res.status(400).json({ error: 'Provide a win-rate threshold from 0.1 to 1 and a minimum games count from 1 to 10000.' });
  }
  const settings = await AdminSettings.findByIdAndUpdate(
    'global',
    {
      $set: {
        winRateAlertThreshold: threshold,
        minimumGamesForWinRateAlert: minimumGames,
        updatedBy: req.userId,
      },
    },
    { new: true, upsert: true, runValidators: true, setDefaultsOnInsert: true },
  );
  await audit(req.userId, 'FAIRNESS_ALERT_SETTINGS_UPDATED', 'AdminSettings', 'global', {
    winRateAlertThreshold: threshold,
    minimumGamesForWinRateAlert: minimumGames,
  });
  res.json({
    winRateAlertThreshold: settings.winRateAlertThreshold,
    minimumGamesForWinRateAlert: settings.minimumGamesForWinRateAlert,
    botsAvailable: false,
    botParticipation: 'DISABLED',
  });
}));

superAdminRouter.get('/audit', asyncRoute(async (_req, res) => {
  const logs = await AdminAuditLog.find()
    .sort({ createdAt: -1 })
    .limit(100)
    .populate('actorId', 'username')
    .lean();
  res.json({
    logs: logs.map((item) => ({
      id: String(item._id),
      actor: item.actorId?.username || 'Unknown',
      action: item.action,
      targetType: item.targetType,
      targetId: item.targetId,
      details: item.details,
      createdAt: item.createdAt,
    })),
  });
}));
