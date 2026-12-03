import { randomInt } from 'node:crypto';
import mongoose from 'mongoose';
import { AdminAlert, GameEntry, Leaderboard, Room, Transaction, User } from './models.js';
import { getCardBoard, hasWinningPattern, numberColumn } from './cards.js';

const stakes = [10, 20, 50, 100, 500, 1000];
const roomTimers = new Map();
const winnerBatches = new Map();
const returnSeconds = Number(process.env.RETURN_TO_LOBBY_SECONDS || 10);
const countdownLength = Number(process.env.ROOM_COUNTDOWN_SECONDS || 20);
const callIntervalMs = Number(process.env.CALL_INTERVAL_MS || 4000);
const winnerWindowMs = Number(process.env.WIN_CLAIM_WINDOW_MS || 250);
let io;

export function attachSocketServer(socketServer) {
  io = socketServer;
}

export async function publishWalletUpdate(userId) {
  if (!io) return;
  try {
    const user = await User.findById(userId).select('walletBalance');
    if (user) io.to(String(userId)).emit('wallet:update', { walletBalance: user.walletBalance });
  } catch (error) {
    console.error('Unable to publish wallet update:', error);
  }
}

function publicRoom(room, playerCount = 0) {
  const object = room.toObject ? room.toObject() : room;
  return {
    id: String(object._id),
    stake: object.stake,
    status: object.status,
    countdownSeconds: object.countdownSeconds,
    countdownEndsAt: object.countdownEndsAt,
    players: playerCount,
    prizePool: object.prizePool,
    roundNumber: object.roundNumber,
    takenCards: object.takenCards.map((card) => card.cardNumber),
    calledNumbers: object.calledNumbers,
    currentNumber: object.currentNumber || null,
    winners: object.winners,
    startedAt: object.startedAt,
    endedAt: object.endedAt,
  };
}

async function roomPlayerCount(roomId, roundNumber) {
  const result = await GameEntry.distinct('userId', { roomId, roundNumber, status: { $ne: 'DISQUALIFIED' } });
  return result.length;
}

export async function publishLobby() {
  if (!io) return;
  const rooms = await getRooms();
  io.to('lobby').emit('lobby:rooms', rooms);
  io.to('lobby').emit('lobby:tournament', await getTournament());
  io.to('super-admins').emit('admin:live', { rooms });
}

export async function getRooms() {
  const rooms = await Room.find().sort({ stake: 1 }).lean();
  return Promise.all(rooms.map(async (room) => ({
    ...publicRoom(room, await roomPlayerCount(room._id, room.roundNumber)),
  })));
}

export async function ensureRooms() {
  await Promise.all(stakes.map((stake) =>
    Room.updateOne({ stake }, { $setOnInsert: { stake } }, { upsert: true }).catch((error) => {
      if (error.code !== 11000) throw error;
    }),
  ));
}

export async function getRoom(roomId) {
  const room = await Room.findById(roomId);
  if (!room) return null;
  return publicRoom(room, await roomPlayerCount(room._id, room.roundNumber));
}

export async function getBoard(cardNumber) {
  return { cardNumber, board: getCardBoard(cardNumber) };
}

export function validateCardNumbers(cardNumbers) {
  if (!Array.isArray(cardNumbers) || cardNumbers.length < 1 || cardNumbers.length > 3) {
    throw Object.assign(new Error('Choose between one and three cards.'), { status: 400 });
  }
  const uniqueCards = [...new Set(cardNumbers)];
  if (uniqueCards.length !== cardNumbers.length || uniqueCards.some((number) =>
    !Number.isInteger(number) || number < 1 || number > 600)) {
    throw Object.assign(new Error('Card numbers must be unique integers from 1 to 600.'), { status: 400 });
  }
  return uniqueCards;
}

export async function joinRoom({ roomId, user, cardNumbers, idempotencyKey }) {
  const uniqueCards = validateCardNumbers(cardNumbers);
  if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 100) {
    throw Object.assign(new Error('A valid idempotency key is required.'), { status: 400 });
  }

  const existing = await GameEntry.findOne({ userId: user._id, idempotencyKey });
  if (existing) {
    const sameRequest = String(existing.roomId) === String(roomId) &&
      existing.cardNumbers.length === uniqueCards.length &&
      existing.cardNumbers.every((cardNumber, index) => cardNumber === uniqueCards[index]);
    if (!sameRequest) throw Object.assign(new Error('Idempotency key was already used for a different join.'), { status: 409 });
    return { entry: existing, room: await getRoom(existing.roomId), repeated: true };
  }

  const session = await mongoose.startSession();
  let createdEntry;
  let joinedRoom;
  try {
    await session.withTransaction(async () => {
      const room = await Room.findById(roomId).session(session);
      if (!room) throw Object.assign(new Error('Room not found.'), { status: 404 });
      if (!['WAITING', 'COUNTDOWN'].includes(room.status)) {
        throw Object.assign(new Error('This round is no longer accepting cards.'), { status: 409 });
      }

      const previouslyTaken = room.takenCards.filter((item) => uniqueCards.includes(item.cardNumber));
      if (previouslyTaken.length) {
        throw Object.assign(new Error(`Card ${previouslyTaken[0].cardNumber} is already taken.`), { status: 409 });
      }

      const totalStake = room.stake * uniqueCards.length;
      const walletUpdate = await User.updateOne(
        { _id: user._id, walletBalance: { $gte: totalStake } },
        { $inc: { walletBalance: -totalStake, 'stats.gamesPlayed': 1 } },
        { session },
      );
      if (walletUpdate.modifiedCount !== 1) {
        throw Object.assign(new Error('Insufficient wallet balance.'), { status: 409 });
      }

      const countdownEndsAt = room.status === 'WAITING'
        ? new Date(Date.now() + countdownLength * 1000)
        : room.countdownEndsAt;
      const changedRoom = await Room.findOneAndUpdate(
        {
          _id: room._id,
          status: { $in: ['WAITING', 'COUNTDOWN'] },
          takenCards: { $not: { $elemMatch: { cardNumber: { $in: uniqueCards } } } },
        },
        {
          $set: room.status === 'WAITING'
            ? { status: 'COUNTDOWN', countdownEndsAt, countdownSeconds: countdownLength }
            : {},
          $addToSet: { takenCards: { $each: uniqueCards.map((cardNumber) => ({ cardNumber, userId: user._id })) } },
          $inc: { prizePool: totalStake },
        },
        { new: true, session },
      );
      if (!changedRoom) throw Object.assign(new Error('A selected card was just taken. Refresh and try again.'), { status: 409 });

      [createdEntry] = await GameEntry.create([{
        roomId: room._id,
        roundNumber: room.roundNumber,
        userId: user._id,
        username: user.username,
        cardNumbers: uniqueCards,
        boardsData: uniqueCards.map((cardNumber) => ({ cardNumber, board: getCardBoard(cardNumber) })),
        markedCells: uniqueCards.map((cardNumber) => ({ cardNumber, numbers: [] })),
        idempotencyKey,
      }], { session });
      await Transaction.create([{
        userId: user._id,
        roomId: room._id,
        roundNumber: room.roundNumber,
        type: 'STAKE',
        amount: -totalStake,
        idempotencyKey: `stake:${idempotencyKey}`,
        description: `Round ${room.roundNumber} entry`,
      }], { session });
      joinedRoom = changedRoom;
    });
  } catch (error) {
    if (error.code === 11000) {
      const duplicate = await GameEntry.findOne({ userId: user._id, idempotencyKey });
      if (duplicate) {
        const sameRequest = String(duplicate.roomId) === String(roomId) &&
          duplicate.cardNumbers.length === uniqueCards.length &&
          duplicate.cardNumbers.every((cardNumber, index) => cardNumber === uniqueCards[index]);
        if (sameRequest) return { entry: duplicate, room: await getRoom(duplicate.roomId), repeated: true };
        throw Object.assign(new Error('Idempotency key was already used for a different join.'), { status: 409 });
      }
    }
    throw error;
  } finally {
    await session.endSession();
  }

  if (io) {
    io.to(String(roomId)).emit('cards:taken', { cardNumbers: uniqueCards, userId: String(user._id) });
    io.to('lobby').emit('lobby:room', await getRoom(roomId));
    io.to('super-admins').emit('admin:room', { room: await getRoom(roomId) });
    await publishWalletUpdate(user._id);
  }
  return { entry: createdEntry, room: publicRoom(joinedRoom), repeated: false };
}

export async function getUserEntry(roomId, userId) {
  const room = await Room.findById(roomId);
  if (!room) return null;
  const entry = await GameEntry.findOne({ roomId, roundNumber: room.roundNumber, userId });
  return entry ? { entry, room: publicRoom(room, await roomPlayerCount(room._id, room.roundNumber)) } : null;
}

export async function markNumber({ roomId, userId, cardNumber, number, marked }) {
  if (!Number.isInteger(cardNumber) || !Number.isInteger(number) || typeof marked !== 'boolean') {
    throw Object.assign(new Error('Invalid mark request.'), { status: 400 });
  }
  if (await User.exists({ _id: userId, status: 'SUSPENDED' })) {
    throw Object.assign(new Error('This account is suspended.'), { status: 403 });
  }
  const room = await Room.findById(roomId);
  const entry = room && await GameEntry.findOne({
    roomId,
    roundNumber: room.roundNumber,
    userId,
    status: 'ACTIVE',
    cardNumbers: cardNumber,
  });
  if (!room || room.status !== 'PLAYING' || !entry) {
    throw Object.assign(new Error('No active card is available in this round.'), { status: 409 });
  }
  const board = entry.boardsData.find((item) => item.cardNumber === cardNumber)?.board;
  if (!board?.some((row) => row.includes(number))) {
    throw Object.assign(new Error('That number is not on this card.'), { status: 400 });
  }
  if (marked && !room.calledNumbers.includes(number)) {
    throw Object.assign(new Error('Only numbers called by the server can be marked.'), { status: 409 });
  }
  const field = 'markedCells.$[card].numbers';
  const update = marked ? { $addToSet: { [field]: number } } : { $pull: { [field]: number } };
  const updateResult = await GameEntry.updateOne(
    { _id: entry._id, status: 'ACTIVE' },
    update,
    { arrayFilters: [{ 'card.cardNumber': cardNumber }] },
  );
  if (updateResult.matchedCount !== 1) {
    throw Object.assign(new Error('This card is no longer active.'), { status: 409 });
  }
  const updatedEntry = await GameEntry.findById(entry._id).select('markedCells');
  const mark = updatedEntry.markedCells.find((item) => item.cardNumber === cardNumber);
  if (io) io.to(String(userId)).emit('game:marks', {
    userId: String(userId),
    cardNumber,
    numbers: mark.numbers,
  });
  return { cardNumber, numbers: mark.numbers };
}

export async function claimBingo({ roomId, userId, cardNumbers }) {
  if (!Array.isArray(cardNumbers) || cardNumbers.length < 1 ||
    cardNumbers.some((number) => !Number.isInteger(number) || number < 1 || number > 600)) {
    throw Object.assign(new Error('Choose a valid card.'), { status: 400 });
  }
  if (await User.exists({ _id: userId, status: 'SUSPENDED' })) {
    throw Object.assign(new Error('This account is suspended.'), { status: 403 });
  }
  const room = await Room.findById(roomId);
  const entry = room && await GameEntry.findOne({
    roomId,
    roundNumber: room.roundNumber,
    userId,
    status: 'ACTIVE',
  });
  if (!room || room.status !== 'PLAYING' || !entry) {
    throw Object.assign(new Error('There is no active game to claim in.'), { status: 409 });
  }

  const validCards = [];
  for (const cardNumber of new Set(cardNumbers)) {
    const boardData = entry.boardsData.find((item) => item.cardNumber === cardNumber);
    if (!boardData) {
      await disqualify(entry, room, 'BINGO claimed on a card you do not own.');
      return { valid: false, disqualified: true, reason: 'BINGO claimed on a card you do not own.' };
    }
    const marks = entry.markedCells.find((item) => item.cardNumber === cardNumber)?.numbers || [];
    if (!hasWinningPattern(boardData.board, marks, room.calledNumbers)) {
      await disqualify(entry, room, 'False BINGO: no valid called-number pattern.');
      return { valid: false, disqualified: true, reason: 'False BINGO: no valid called-number pattern.' };
    }
    validCards.push(cardNumber);
  }

  const claimUpdate = await GameEntry.updateOne(
    { _id: entry._id, status: 'ACTIVE' },
    { $addToSet: { bingoClaims: { $each: validCards } } },
  );
  if (claimUpdate.matchedCount !== 1) {
    throw Object.assign(new Error('This entry is no longer active.'), { status: 409 });
  }
  const updatedEntry = await GameEntry.findById(entry._id);
  queueWinnerFinalization(room, updatedEntry);
  return { valid: true, pending: true, cards: validCards };
}

async function disqualify(entry, room, reason) {
  const disqualified = await GameEntry.updateOne(
    { _id: entry._id, status: 'ACTIVE' },
    { $set: { status: 'DISQUALIFIED' } },
  );
  if (disqualified.matchedCount !== 1) return;
  await Room.updateOne(
    { _id: room._id, roundNumber: room.roundNumber },
    { $pull: { takenCards: { userId: entry.userId } } },
  );
  if (io) io.to(String(room._id)).emit('game:disqualified', {
    userId: String(entry.userId),
    reason,
  });
  try {
    const [alert] = await AdminAlert.create([{
      category: 'GAME_INTEGRITY',
      severity: 'HIGH',
      message: reason,
      userId: entry.userId,
    }]);
    if (io) io.to('super-admins').emit('admin:alert', {
      id: String(alert._id),
      category: alert.category,
      severity: alert.severity,
      message: alert.message,
      status: alert.status,
      createdAt: alert.createdAt,
    });
  } catch (error) {
    console.error('Unable to persist game integrity alert:', error);
  }
  await publishLobby();
}

function queueWinnerFinalization(room, entry) {
  const key = `${room._id}:${room.roundNumber}`;
  let batch = winnerBatches.get(key);
  if (!batch) {
    batch = {};
    winnerBatches.set(key, batch);
    setTimeout(() => {
      finalizeWinners(room._id, room.roundNumber, key).catch((error) => {
        console.error('Unable to finalize round winners:', error);
        winnerBatches.delete(key);
      });
    }, winnerWindowMs);
  }
}

async function finalizeWinners(roomId, roundNumber, batchKey) {
  const session = await mongoose.startSession();
  let result;
  try {
    await session.withTransaction(async () => {
      const room = await Room.findOne({ _id: roomId, roundNumber, status: 'PLAYING' }).session(session);
      if (!room) return;
      const entries = await GameEntry.find({
        roomId,
        roundNumber,
        status: 'ACTIVE',
        bingoClaims: { $ne: [] },
      }).session(session);
      const winners = entries.flatMap((entry) => entry.bingoClaims.map((cardNumber) => ({
        entry,
        cardNumber,
        username: entry.username,
        userId: entry.userId,
      })));
      if (!winners.length) return;

      const centsTotal = Math.round(room.prizePool * 100);
      const centsEach = Math.floor(centsTotal / winners.length);
      let remainder = centsTotal - centsEach * winners.length;
      winners.sort((left, right) => left.cardNumber - right.cardNumber || String(left.userId).localeCompare(String(right.userId)));
      const finalizedWinners = winners.map((winner) => {
        const cents = centsEach + (remainder > 0 ? 1 : 0);
        remainder = Math.max(0, remainder - 1);
        return { ...winner, payout: cents / 100 };
      });

      for (const winner of finalizedWinners) {
        await User.updateOne(
          { _id: winner.userId },
          {
            $inc: {
              walletBalance: winner.payout,
              'stats.wins': 1,
              'stats.totalPrize': winner.payout,
              tournamentPoints: winner.payout,
              tournamentWins: 1,
            },
          },
          { session },
        );
        await Transaction.create([{
          userId: winner.userId,
          roomId,
          roundNumber,
          type: 'PAYOUT',
          amount: winner.payout,
          description: `Round ${roundNumber} BINGO payout`,
        }], { session });
        await updateLeaderboards(winner.userId, winner.username, winner.payout, session);
        const winnerEntry = entries.find((entry) => String(entry._id) === String(winner.entry._id));
        winnerEntry.status = 'WON';
        winnerEntry.payout += winner.payout;
      }
      for (const entry of entries) await entry.save({ session });
      room.status = 'ENDED';
      room.endedAt = new Date();
      room.countdownSeconds = returnSeconds;
      room.winners = finalizedWinners.map(({ userId, username, cardNumber, payout }) => ({
        userId,
        username,
        cardNumber,
        payout,
      }));
      await room.save({ session });
      result = { room, winners: room.winners, prizePool: room.prizePool };
    });
  } finally {
    await session.endSession();
    winnerBatches.delete(batchKey);
  }
  if (result && io) {
    io.to(String(roomId)).emit('game:winners', {
      roomId: String(roomId),
      roundNumber,
      prizePool: result.prizePool,
      winners: result.winners,
      returnToLobbySeconds: returnSeconds,
    });
    await Promise.all(result.winners.map(async (winner) => {
      const user = await User.findById(winner.userId).select('walletBalance');
      if (user) io.to(String(winner.userId)).emit('wallet:update', { walletBalance: user.walletBalance });
    }));
    await publishLobby();
  }
}

async function updateLeaderboards(userId, username, prize, session) {
  const now = new Date();
  const utcDay = now.toISOString().slice(0, 10);
  const weekStart = new Date(`${utcDay}T00:00:00.000Z`);
  weekStart.setUTCDate(weekStart.getUTCDate() - ((weekStart.getUTCDay() + 6) % 7));
  const thisWeek = weekStart.toISOString().slice(0, 10);
  const periods = [
    ['DAILY', utcDay],
    ['WEEKLY', thisWeek],
  ];
  for (const [period, periodKey] of periods) {
    await Leaderboard.updateOne(
      { userId, period, periodKey },
      { $set: { username }, $inc: { points: prize, wins: 1, prize } },
      { upsert: true, session },
    );
  }
}

async function callNextNumber(room) {
  const remaining = Array.from({ length: 70 }, (_, index) => index + 1)
    .filter((number) => !room.calledNumbers.includes(number));
  if (!remaining.length) {
    await Room.updateOne(
      { _id: room._id, roundNumber: room.roundNumber, status: 'PLAYING' },
      { $set: { status: 'ENDED', endedAt: new Date(), countdownSeconds: returnSeconds } },
    );
    if (io) io.to(String(room._id)).emit('game:ended', { reason: 'ALL_NUMBERS_CALLED', returnToLobbySeconds: returnSeconds });
    return;
  }
  const number = remaining[randomInt(remaining.length)];
  const calledAt = new Date();
  const updated = await Room.findOneAndUpdate(
    {
      _id: room._id,
      roundNumber: room.roundNumber,
      status: 'PLAYING',
      lastCallAt: room.lastCallAt || null,
    },
    {
      $push: { calledNumbers: number },
      $set: { currentNumber: number, lastCallAt: calledAt },
    },
    { new: true },
  );
  if (!updated) return;
  if (io) io.to(String(room._id)).emit('game:call', {
    current: { number, column: numberColumn(number) },
    recent: updated.calledNumbers.slice(-5).reverse().map((value) => ({ number: value, column: numberColumn(value) })),
    calledNumbers: updated.calledNumbers,
  });
  if (io) io.to('super-admins').emit('admin:room', {
    room: publicRoom(updated, await roomPlayerCount(updated._id, updated.roundNumber)),
  });
}

async function tickRooms() {
  const now = new Date();
  const countdownRooms = await Room.find({ status: 'COUNTDOWN' });
  for (const room of countdownRooms) {
    const remaining = Math.max(0, Math.ceil((room.countdownEndsAt.getTime() - now.getTime()) / 1000));
    if (remaining === 0) {
      const started = await Room.findOneAndUpdate(
        { _id: room._id, roundNumber: room.roundNumber, status: 'COUNTDOWN', countdownEndsAt: { $lte: now } },
        { $set: { status: 'PLAYING', countdownSeconds: 0, startedAt: now, lastCallAt: null } },
        { new: true },
      );
      if (started && io) {
        io.to(String(room._id)).emit('room:started', publicRoom(started, await roomPlayerCount(started._id, started.roundNumber)));
        io.to('lobby').emit('lobby:room', publicRoom(started));
      }
    } else {
      await Room.updateOne({ _id: room._id, status: 'COUNTDOWN' }, { $set: { countdownSeconds: remaining } });
      if (io) {
        const state = publicRoom(room, await roomPlayerCount(room._id, room.roundNumber));
        state.countdownSeconds = remaining;
        io.to(String(room._id)).emit('room:tick', state);
        io.to('lobby').emit('lobby:room', state);
      }
    }
  }

  const playingRooms = await Room.find({
    status: 'PLAYING',
    $or: [{ lastCallAt: null }, { lastCallAt: { $lte: new Date(now.getTime() - callIntervalMs) } }],
  });
  for (const room of playingRooms) await callNextNumber(room);

  const endedRooms = await Room.find({
    status: 'ENDED',
    endedAt: { $lte: new Date(now.getTime() - returnSeconds * 1000) },
  });
  for (const room of endedRooms) {
    const reset = await Room.findOneAndUpdate(
      { _id: room._id, roundNumber: room.roundNumber, status: 'ENDED' },
      {
        $set: {
          status: 'WAITING',
          countdownSeconds: 0,
          prizePool: 0,
          takenCards: [],
          calledNumbers: [],
          currentNumber: null,
          winners: [],
          countdownEndsAt: null,
          startedAt: null,
          endedAt: null,
          lastCallAt: null,
        },
        $inc: { roundNumber: 1 },
      },
      { new: true },
    );
    if (reset && io) {
      io.to(String(room._id)).emit('room:reset', publicRoom(reset));
      io.to('lobby').emit('lobby:room', publicRoom(reset));
    }
  }

  if (io) {
    const lobbyRooms = await getRooms();
    io.to('lobby').emit('lobby:rooms', lobbyRooms);
    io.to('lobby').emit('lobby:clock', {
      serverTime: now.toISOString(),
      countdownSeconds: tournamentSecondsRemaining(now),
    });
    const finishedRooms = await Room.find({ status: 'ENDED' });
    for (const room of finishedRooms) {
      const countdownSeconds = Math.max(0, returnSeconds - Math.floor((now.getTime() - room.endedAt.getTime()) / 1000));
      const state = publicRoom(room, await roomPlayerCount(room._id, room.roundNumber));
      state.countdownSeconds = countdownSeconds;
      io.to(String(room._id)).emit('room:tick', state);
    }
  }
}

export function startGameEngine() {
  if (roomTimers.has('tick')) return;
  const timer = setInterval(() => {
    tickRooms().catch((error) => console.error('Game room tick failed:', error));
  }, 1000);
  timer.unref();
  roomTimers.set('tick', timer);
}

export async function getLeaderboard(period) {
  const now = new Date();
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monday = new Date(day);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const lastMonday = new Date(monday);
  lastMonday.setUTCDate(lastMonday.getUTCDate() - 7);
  const periodKey = period === 'DAILY'
    ? day.toISOString().slice(0, 10)
    : period === 'LAST_WEEK'
      ? lastMonday.toISOString().slice(0, 10)
      : monday.toISOString().slice(0, 10);
  const rows = await Leaderboard.find({
    period: period === 'LAST_WEEK' ? 'WEEKLY' : period,
    periodKey,
  }).sort({ points: -1, wins: -1 }).limit(30).lean();
  return rows.map((row, index) => ({
    rank: index + 1,
    playerId: row.username,
    wins: row.wins,
    prize: row.prize,
    points: row.points,
  }));
}

export async function getTournament() {
  const now = new Date();
  const nextMonday = nextMondayUtc(now);
  const weekStart = new Date(nextMonday);
  weekStart.setUTCDate(weekStart.getUTCDate() - 7);
  const periodKey = weekStart.toISOString().slice(0, 10);
  const [contribution] = await Transaction.aggregate([
    { $match: { type: 'STAKE', createdAt: { $gte: weekStart, $lt: nextMonday } } },
    { $group: { _id: null, pool: { $sum: { $multiply: ['$amount', -1] } } } },
  ]);
  const leaderboard = await Leaderboard.find({ period: 'WEEKLY', periodKey }).sort({ points: -1, wins: -1 }).lean();
  return {
    pool: contribution?.pool ?? 0,
    leaders: leaderboard.slice(0, 10).map((item, index) => ({
      rank: index + 1,
      username: item.username,
      prize: item.prize,
    })),
    startsAt: nextMonday.toISOString(),
    endsAt: nextMonday.toISOString(),
    countdownSeconds: tournamentSecondsRemaining(now),
  };
}

function nextMondayUtc(now) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const monday = new Date(day);
  monday.setUTCDate(monday.getUTCDate() - ((monday.getUTCDay() + 6) % 7));
  const nextMonday = new Date(monday);
  nextMonday.setUTCDate(nextMonday.getUTCDate() + 7);
  return nextMonday;
}

function tournamentSecondsRemaining(now) {
  return Math.max(0, Math.floor((nextMondayUtc(now).getTime() - now.getTime()) / 1000));
}
